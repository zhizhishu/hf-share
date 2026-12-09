// Modified from WaftMail (Apache-2.0, 4d276588a055c15fb44a256f1a5af974dc8d05ea); changes:
// ambient declaration (CSS-equivalent comment syntax), ported from the same need as
// src/lib/security/assets.d.ts: this tsconfig has no `vite/client` types and no `@/` alias, so
// the provider SVG imports are typed here, next to the artwork they describe.
declare module "*.svg" {
  const src: string;
  export default src;
}
