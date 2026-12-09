// Ambient declaration so the mail-security stylesheet can be imported from a component
// ("own CSS self-import") while `tsc -p tsconfig.json --noEmit` still type-checks the project.
// `vite/client` types are not part of this tsconfig (`"types": ["node"]`), and adding them or a
// root-level *.d.ts would touch files outside this work's write scope.

declare module "*.css";
