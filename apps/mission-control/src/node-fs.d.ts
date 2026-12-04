// Only the one call the brand test makes; avoids pulling in all of @types/node.
declare module "node:fs" {
  export function readFileSync(path: string, encoding: "utf8"): string;
}
