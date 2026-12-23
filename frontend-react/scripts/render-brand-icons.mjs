import {readFile} from "node:fs/promises";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {chromium} from "playwright";

const publicRoot = fileURLToPath(new URL("../public/", import.meta.url));
const source = async name => {
  const svg = await readFile(path.join(publicRoot, "brand", name));
  return `data:image/svg+xml;base64,${svg.toString("base64")}`;
};
const logo = await source("logo.svg");
const mini = await source("favicon.svg");
const sizes = [
  ["brand/favicon-16.png", 16],
  ["brand/favicon-32.png", 32],
  ["brand/favicon.png", 64],
  ["favicon.png", 32],
  ["apple-touch-icon.png", 180],
  ["brand/apple-touch-icon.png", 180],
  ["apple-touch-icon-precomposed.png", 180],
  ["brand/icon.png", 1024],
  ["brand/icon-192.png", 192],
  ["brand/icon-512.png", 512],
  ["brand/icon-1024.png", 1024],
];

const browser = await chromium.launch({headless: true});
try {
  const page = await browser.newPage({viewport: {width: 1024, height: 1024}});
  for (const [file, size] of sizes) {
    // Home-screen icons need an opaque background and room for the circular mask.
    const home = size >= 180;
    await page.setViewportSize({width: size, height: size});
    await page.setContent(`<style>
      body { margin: 0 }
      img { display: block; width: 100%; height: 100% }
      .home { background: #02284F; color-scheme: dark }
      .home img { transform: translate(-1.5%, -1%) scale(.74) }
    </style><body class="${home ? "home" : ""}"><img src="${size === 16 ? mini : logo}">`);
    await page.locator("img").evaluate(img => img.decode());
    await page.screenshot({path: path.join(publicRoot, file), omitBackground: !home});
  }
} finally {
  await browser.close();
}
