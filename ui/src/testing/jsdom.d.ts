/** The part of jsdom the test setup uses. jsdom ships no types, and this Package needs no more. */
declare module "jsdom" {
  export class JSDOM {
    constructor(html?: string);
    readonly window: object;
  }
}
