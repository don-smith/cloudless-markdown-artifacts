//! Local-only inspection. Never put ignored paths into records or reader Ports.
use std::collections::BTreeSet;
use std::path::Path;

use cloudless_package_sdk::{CancellationToken, Context};
use ignore::{WalkBuilder, gitignore::GitignoreBuilder};
use serde::{Deserialize, Serialize};

use super::{Result, State, checked, invalid, model};
use crate::{index, paths, root};

#[derive(Clone, Copy, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Group {
    Rules,
    Unsupported,
    Links,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Request {
    root_id: String,
    group: Option<Group>,
    after: Option<String>,
}

#[derive(Serialize, Default)]
pub(super) struct Page {
    rules: usize,
    unsupported: usize,
    links: usize,
    paths: Vec<String>,
    more: bool,
    partial: bool,
}

// The ordinary index prunes ignored directories. Only inspect inside those
// directories on request or before a rule change can widen local access.
fn walk(
    root: &Path,
    cancel: &CancellationToken,
    mut visit: impl FnMut(String, bool),
) -> Result<bool> {
    let mut builder = WalkBuilder::new(root);
    builder
        .standard_filters(false)
        .follow_links(false)
        .filter_entry(|entry| {
            entry.depth() == 0
                || !entry.file_name().to_str().is_some_and(|name| {
                    [".git", ".hg", ".svn", model::CONFLICTS]
                        .iter()
                        .any(|n| name.eq_ignore_ascii_case(n))
                })
        });
    let mut partial = false;
    for (n, result) in builder.build().enumerate() {
        if cancel.is_cancelled() {
            return Err(invalid());
        }
        if n > index::MAX_ENTRIES {
            return Ok(true);
        }
        let Ok(entry) = result else {
            partial = true;
            continue;
        };
        if entry.depth() == 0 {
            continue;
        }
        let Some(kind) = entry.file_type() else {
            partial = true;
            continue;
        };
        if kind.is_dir() {
            continue;
        }
        let Some(relative) = entry
            .path()
            .strip_prefix(root)
            .ok()
            .and_then(paths::display)
        else {
            partial = true;
            continue;
        };
        if paths::check_relative(&relative).is_err() {
            partial = true;
            continue;
        }
        visit(relative, kind.is_symlink());
    }
    Ok(partial)
}

impl Request {
    fn page(
        &self,
        folder: &Path,
        remote: &BTreeSet<String>,
        cancel: &CancellationToken,
    ) -> Result<Page> {
        let listed = index::scan(folder, index::MAX_ENTRIES, cancel)?;
        let mut page = Page::default();
        let mut selected = BTreeSet::new();
        let mut rules = remote.clone();
        let mut add = |group, path: String| {
            if self.group == Some(group) && self.after.as_ref().is_none_or(|after| &path > after) {
                selected.insert(path);
            }
        };
        page.partial = walk(folder, cancel, |path, link| {
            rules.remove(&path);
            if link {
                page.links += 1;
                add(Group::Links, path);
            } else if !model::rule(&path) && !listed.files.contains_key(&path) {
                if model::limit(&path).is_none() {
                    page.unsupported += 1;
                    add(Group::Unsupported, path);
                } else if !listed.truncated {
                    rules.insert(path);
                }
            }
        })? || listed.truncated
            || !listed.diagnostics.is_empty();
        page.rules = rules.len();
        for path in rules {
            add(Group::Rules, path);
        }
        // Even worst-case JSON escaping must fit a 256 KiB UI response.
        let mut bytes = 0;
        for path in selected {
            bytes += path.len();
            if page.paths.len() == 100 || bytes > 32 * 1024 {
                page.more = true;
                break;
            }
            page.paths.push(path);
        }
        Ok(page)
    }
}

pub(super) async fn inspect(ctx: Context<State>, input: Request) -> Result<Page> {
    let record = checked(&ctx.state().shared, &input.root_id)?;
    let remote = ctx
        .state()
        .sync
        .active()
        .await
        .ok_or_else(invalid)?
        .ignored_paths;
    let id = input.root_id.clone();
    let page = ctx
        .blocking(move |cancel| input.page(&root::open(&record)?, &remote, cancel))
        .await?;
    checked(&ctx.state().shared, &id)?;
    Ok(page)
}

/// A remote rule must not silently publish a previously ignored local file.
/// Compare only the changed policy, conservatively including parent matches.
/// Incomplete inspection is not permission to relax a rule.
pub(super) fn protects_local_files(
    folder: &Path,
    rule: &str,
    current: Option<&[u8]>,
    incoming: Option<&[u8]>,
    cancel: &CancellationToken,
    already_shared: impl Fn(&str) -> bool,
) -> Result<bool> {
    let file = folder.join(rule);
    let base = file.parent().ok_or_else(invalid)?;
    let parse = |contents: Option<&[u8]>| {
        let mut builder = GitignoreBuilder::new(base);
        for line in std::str::from_utf8(contents.unwrap_or_default())
            .ok()?
            .lines()
        {
            builder.add_line(None, line).ok()?;
        }
        builder.build().ok()
    };
    let (Some(old), Some(new)) = (parse(current), parse(incoming)) else {
        return Ok(true);
    };
    if old.num_ignores() == 0 && new.num_whitelists() == 0 {
        return Ok(false);
    }
    let mut risk = false;
    let partial = walk(folder, cancel, |path, link| {
        if risk || link || model::rule(&path) || model::limit(&path).is_none() {
            return;
        }
        let absolute = folder.join(&path);
        if !absolute.starts_with(base) {
            return;
        }
        for (depth, item) in absolute.ancestors().take_while(|p| *p != base).enumerate() {
            let before = old.matched(item, depth != 0);
            let after = new.matched(item, depth != 0);
            if (before.is_ignore() && !after.is_ignore())
                || (!before.is_whitelist() && after.is_whitelist())
            {
                risk = !already_shared(&path);
                break;
            }
        }
    })?;
    Ok(partial || risk)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn groups_local_and_incoming_paths_once_without_vcs_contents_or_link_targets() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        for name in [".git", ".hg", ".svn", "Cloudless Conflicts", "private"] {
            fs::create_dir(root.join(name)).unwrap();
            fs::write(root.join(name).join("hidden.md"), "").unwrap();
        }
        fs::write(root.join(".ignore"), "private/\n").unwrap();
        fs::write(root.join("visible.md"), "").unwrap();
        fs::write(root.join("big.png"), vec![0; 180_001]).unwrap();
        std::os::unix::fs::symlink(root.join(".git"), root.join("shortcut")).unwrap();
        for n in 0..102 {
            fs::write(root.join(format!("file-{n:03}.bin")), "").unwrap();
        }
        let remote = BTreeSet::from(["private/hidden.md".into(), "private/incoming.md".into()]);
        let inspect = |group, after| {
            Request {
                root_id: String::new(),
                group,
                after,
            }
            .page(root, &remote, &CancellationToken::new())
            .unwrap()
        };
        let counts = inspect(None, None);
        assert_eq!(
            (counts.rules, counts.unsupported, counts.links),
            (2, 102, 1)
        );
        assert!(!counts.partial && counts.paths.is_empty());
        assert_eq!(
            inspect(Some(Group::Rules), None).paths,
            ["private/hidden.md", "private/incoming.md"]
        );
        assert_eq!(inspect(Some(Group::Links), None).paths, ["shortcut"]);
        let first = inspect(Some(Group::Unsupported), None);
        assert!(first.more);
        assert_eq!(first.paths.len(), 100);
        let end = inspect(Some(Group::Unsupported), first.paths.last().cloned());
        assert_eq!(end.paths, ["file-100.bin", "file-101.bin"]);
        assert!(!end.more);
    }
}
