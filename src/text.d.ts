/** The build loads .md files as their text: tsup and the plugin build with esbuild's text loader, the tests with a vitest plugin. */
declare module "*.md" {
  const text: string;
  export default text;
}
