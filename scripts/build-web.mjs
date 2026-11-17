import { copyFileSync, mkdirSync, rmSync } from "node:fs";
import { build, context } from "esbuild";

const outdir = "web/dist";
const watch = process.argv.includes("--watch");
rmSync(outdir, { recursive: true, force: true });
mkdirSync(`${outdir}/assets`, { recursive: true });

const options = {
  entryPoints: ["web/src/main.tsx"],
  bundle: true,
  outfile: `${outdir}/assets/app.js`,
  platform: "browser",
  target: ["es2022"],
  format: "esm",
  jsx: "automatic",
  sourcemap: true,
  minify: true,
  define: {
    "process.env.NODE_ENV": '"production"',
  },
  logLevel: "info",
};

copyFileSync("web/index.html", `${outdir}/index.html`);
copyFileSync("web/src/styles.css", `${outdir}/styles.css`);

if (watch) {
  const ctx = await context(options);
  await ctx.watch();
  console.log("watching web/src …");
} else {
  await build(options);
  console.log("web build complete:", outdir);
}
