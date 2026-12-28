use cloudless_generated_package_backend::{ROOT_SET, router};
use cloudless_package_sdk::testing::HarnessBuilder;
use serde_json::json;

#[tokio::test]
async fn mapping_stays_local_and_cannot_fall_back_without_person_grants() {
    let data = tempfile::tempdir().unwrap();
    let folder = tempfile::tempdir().unwrap();
    let mut host = HarnessBuilder::new(router().into_backend())
        .package_identity("team.cloudless.markdown-artifacts")
        .data_directory(data.path())
        .start()
        .await;
    host.activate().await.unwrap();
    let result = host
        .request(ROOT_SET, json!({"path":folder.path()}))
        .await
        .unwrap();
    let root = &result["root"]["rootId"];
    let status = host
        .request("markdown-artifacts.sync.status", json!({"rootId":root}))
        .await
        .unwrap();
    assert_eq!(status["active"], false);
    for scope in [json!(null), json!("a".repeat(64))] {
        let refusal = host
            .request(
                "markdown-artifacts.sync.connect",
                json!({"rootId":root,"scopeId":scope}),
            )
            .await
            .unwrap_err();
        assert_eq!(refusal.code(), "package.capability_not_granted");
    }
    assert!(!data.path().join("sync.json").exists());
    host.shutdown().await.unwrap();
}
