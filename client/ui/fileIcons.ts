// Rich file-type and semantic folder icons with calibrated dark & light palettes.
// Pure (no React): unit-tested against Paseo's `findSvgIconProblem` so every inline SVG renders cleanly on both web
// and native hosts. Colors are passed externally via `<Glyph icon={spec.icon} color={spec.color} />` while the SVGs
// themselves paint strictly with `currentColor`.

import * as codicon from "./codicons.ts";
import type { Codicon } from "./codicons.ts";

const STROKE = 'fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"';

const strokeIcon = (body: string): Codicon => ({
  svg: `<svg width="16" height="16" viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg" ${STROKE}><g ${STROKE}>${body}</g></svg>`,
});

const fillIcon = (body: string): Codicon => ({
  svg: `<svg width="16" height="16" viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg" fill="currentColor">${body}</svg>`,
});

// --- Crisp 16x16 vector glyphs (no <text>, no hardcoded hex colors) -----------------------------------------------

/** Rounded square with crisp vector "TS" monogram. */
const tsBadge = strokeIcon(
  '<rect x="1.75" y="1.75" width="12.5" height="12.5" rx="2.2"/><path d="M4.3 6.2H8.3M6.3 6.2V11.3"/><path d="M12.1 6.8C11.7 6.3 11.1 6.1 10.4 6.2C9.6 6.3 9.2 6.8 9.3 7.5C9.4 8.2 10.1 8.4 10.9 8.6C11.7 8.9 12.2 9.2 12.2 10C12.2 10.8 11.5 11.3 10.6 11.3C9.8 11.3 9.2 11 8.9 10.5"/>',
);

/** Rounded square with crisp vector "JS" monogram. */
const jsBadge = strokeIcon(
  '<rect x="1.75" y="1.75" width="12.5" height="12.5" rx="2.2"/><path d="M7.2 6.2V10.1C7.2 10.9 6.6 11.4 5.8 11.4C5.1 11.4 4.6 11.1 4.4 10.6"/><path d="M12.1 6.8C11.7 6.3 11.1 6.1 10.4 6.2C9.6 6.3 9.2 6.8 9.3 7.5C9.4 8.2 10.1 8.4 10.9 8.6C11.7 8.9 12.2 9.2 12.2 10C12.2 10.8 11.5 11.3 10.6 11.3C9.8 11.3 9.2 11 8.9 10.5"/>',
);

/** React / JSX orbital atom glyph. */
const jsxAtom = strokeIcon(
  '<circle cx="8" cy="8" r="1.35" fill="currentColor" stroke="none"/><path d="M14 8C14 9.5 11.3 10.7 8 10.7C4.7 10.7 2 9.5 2 8C2 6.5 4.7 5.3 8 5.3C11.3 5.3 14 6.5 14 8Z"/><path d="M11 2.8C12.3 3.5 11.8 6.4 10.3 9.3C8.7 12.2 6.4 14 5 13.2C3.7 12.5 4.2 9.6 5.7 6.7C7.3 3.8 9.6 2 11 2.8Z"/><path d="M5 2.8C6.4 2 8.7 3.8 10.3 6.7C11.8 9.6 12.3 12.5 11 13.2C9.6 14 7.3 12.2 5.7 9.3C4.2 6.4 3.7 3.5 5 2.8Z"/>',
);

/** JSON curly braces `{ }`. */
const jsonBraces = strokeIcon(
  '<path d="M5.7 2.5C4.5 2.5 4 3.1 4 4.2V6.2C4 7.2 3.4 7.7 2.4 8C3.4 8.3 4 8.8 4 9.8V11.8C4 12.9 4.5 13.5 5.7 13.5"/><path d="M10.3 2.5C11.5 2.5 12 3.1 12 4.2V6.2C12 7.2 12.6 7.7 13.6 8C12.6 8.3 12 8.8 12 9.8V11.8C12 12.9 11.5 13.5 10.3 13.5"/><circle cx="8" cy="8" r="0.9" fill="currentColor" stroke="none"/>',
);

/** 3D package cube for package.json / manifests. */
const packageBox = strokeIcon(
  '<path d="M8 1.8L13.5 4.8V11.2L8 14.2L2.5 11.2V4.8L8 1.8Z"/><path d="M2.5 4.8L8 7.8L13.5 4.8"/><path d="M8 7.8V14.2"/>',
);

/** Padlock glyph for lockfiles. */
const lockShield = strokeIcon(
  '<rect x="3.2" y="7.2" width="9.6" height="6.8" rx="1.6"/><path d="M5.4 7.2V5.1C5.4 3.6 6.5 2.4 8 2.4C9.5 2.4 10.6 3.6 10.6 5.1V7.2"/><circle cx="8" cy="10.6" r="0.9" fill="currentColor" stroke="none"/>',
);

/** Markdown badge with M and down arrow. */
const markdownDoc = strokeIcon(
  '<rect x="1.6" y="3" width="12.8" height="10" rx="1.8"/><path d="M3.8 10.5V5.7L5.7 8.1L7.6 5.7V10.5"/><path d="M11.1 5.7V10.2M9.7 8.9L11.1 10.4L12.5 8.9"/>',
);

/** Open book glyph for README / OVERVIEW / CHANGELOG. */
const readmeBook = strokeIcon(
  '<path d="M2 3.5H6.2C7.2 3.5 8 4.2 8 5.2V13C7.2 12.4 6.2 12.1 5 12.1H2V3.5Z"/><path d="M14 3.5H9.8C8.8 3.5 8 4.2 8 5.2V13C8.8 12.4 9.8 12.1 11 12.1H14V3.5Z"/>',
);

/** Interlocking snake blocks for Python. */
const pythonGlyph = strokeIcon(
  '<path d="M8 2.2H5.6C4.6 2.2 4 2.9 4 3.9V5.8H8V6.6H3.8C2.8 6.6 2.2 7.4 2.2 8.4V10.1C2.2 11.1 2.9 11.8 3.9 11.8H5.4"/><path d="M8 13.8H10.4C11.4 13.8 12 13.1 12 12.1V10.2H8V9.4H12.2C13.2 9.4 13.8 8.6 13.8 7.6V5.9C13.8 4.9 13.1 4.2 12.1 4.2H10.6"/><circle cx="6.2" cy="4" r="0.7" fill="currentColor" stroke="none"/><circle cx="9.8" cy="12" r="0.7" fill="currentColor" stroke="none"/>',
);

/** Precision gear for Rust / build systems. */
const rustGear = strokeIcon(
  '<circle cx="8" cy="8" r="2.3"/><path d="M8 1.8V3.3M8 12.7V14.2M1.8 8H3.3M12.7 8H14.2M3.6 3.6L4.7 4.7M11.3 11.3L12.4 12.4M12.4 3.6L11.3 4.7M4.7 11.3L3.6 12.4"/><circle cx="8" cy="8" r="4.6"/>',
);

/** Speed-lines + forward chevron for Go. */
const goBolt = strokeIcon(
  '<path d="M2 5.4H5.2M1.6 8H4.6M2.4 10.6H5.2"/><path d="M10.8 4.3C8.7 4.3 7.2 5.9 7.2 8C7.2 10.1 8.7 11.7 10.9 11.7C12.8 11.7 14 10.5 14 8.7V8.2H10.7"/>',
);

/** Angle brackets `< / >` for HTML / XML / Astro. */
const htmlCode = strokeIcon(
  '<path d="M5.2 4.4L1.9 8L5.2 11.6"/><path d="M10.8 4.4L14.1 8L10.8 11.6"/><path d="M9.1 3.2L6.9 12.8"/>',
);

/** Hash `#` cascade for CSS / SCSS / Less. */
const cssStyle = strokeIcon(
  '<path d="M6.2 2.4L4.8 13.6M11.2 2.4L9.8 13.6M2.6 6H13.6M2.2 10.2H13.2"/>',
);

/** Layered V chevron for Vue / Svelte / UI components. */
const vueChevron = strokeIcon(
  '<path d="M2 3.2L8 13.2L14 3.2"/><path d="M5.2 3.2L8 8.1L10.8 3.2"/>',
);

/** Tuning sliders for YAML / TOML / INI / config files. */
const yamlSliders = strokeIcon(
  '<path d="M2.4 4.2H13.6M2.4 8H13.6M2.4 11.8H13.6"/><circle cx="5.5" cy="4.2" r="1.4" fill="currentColor" stroke="none"/><circle cx="10.5" cy="8" r="1.4" fill="currentColor" stroke="none"/><circle cx="6.8" cy="11.8" r="1.4" fill="currentColor" stroke="none"/>',
);

/** Terminal `>_` prompt for shell / scripts / Makefile. */
const terminalPrompt = strokeIcon(
  '<rect x="1.8" y="2.6" width="12.4" height="10.8" rx="1.8"/><path d="M4.5 6.1L7 8.2L4.5 10.3"/><path d="M8.5 10.3H11.5"/>',
);

/** Container blocks for Docker / Compose. */
const dockerBlocks = strokeIcon(
  '<rect x="2.2" y="8" width="11.6" height="4.8" rx="1.2"/><rect x="3.5" y="4.5" width="2.6" height="2.4"/><rect x="6.8" y="4.5" width="2.6" height="2.4"/><rect x="10.1" y="4.5" width="2.4" height="2.4"/><rect x="6.8" y="1.8" width="2.6" height="2.1"/>',
);

/** Three-node Git branch glyph for .gitignore / .gitmodules / .gitattributes. */
const gitFile = strokeIcon(
  '<circle cx="4.5" cy="3.5" r="1.6"/><circle cx="4.5" cy="12.5" r="1.6"/><circle cx="12" cy="6.5" r="1.6"/><path d="M4.5 5.1V10.9"/><path d="M5.7 11.3C6.8 8.3 8.1 6.5 10.4 6.5"/>',
);

/** Stacked database cylinder for SQL / Prisma / GraphQL. */
const databaseCyl = strokeIcon(
  '<path d="M3 4.2C3 3.1 5.2 2.2 8 2.2C10.8 2.2 13 3.1 13 4.2C13 5.3 10.8 6.2 8 6.2C5.2 6.2 3 5.3 3 4.2Z"/><path d="M3 4.2V11.8C3 12.9 5.2 13.8 8 13.8C10.8 13.8 13 12.9 13 11.8V4.2"/><path d="M3 8C3 9.1 5.2 10 8 10C10.8 10 13 9.1 13 8"/>',
);

/** Test flask / beaker for *.test.* / *.spec.*. */
const testFlask = strokeIcon(
  '<path d="M6 2.2H10"/><path d="M6.7 2.2V6.1L3.1 12.3C2.7 13 3.2 13.8 4 13.8H12C12.8 13.8 13.3 13 12.9 12.3L9.3 6.1V2.2"/><path d="M4.8 10.2H11.2"/>',
);

/** Picture frame with mountain & sun for images & SVG. */
const imageFrame = strokeIcon(
  '<rect x="2" y="2.6" width="12" height="10.8" rx="1.6"/><circle cx="5.6" cy="6" r="1.1" fill="currentColor" stroke="none"/><path d="M2.4 11.8L6 8.3L8.6 10.8L10.8 8.8L13.6 11.8"/>',
);

/** Archive box with zipper stripe for .zip / .tgz / binaries. */
const archiveZip = strokeIcon(
  '<rect x="2.2" y="2.4" width="11.6" height="11.2" rx="1.6"/><path d="M2.2 5.6H13.8"/><path d="M8 5.6V13.6"/><path d="M6.6 8.2H9.4M6.6 10.8H9.4"/>',
);

/** Ribbon certificate for LICENSE / NOTICE. */
const licenseCert = strokeIcon(
  '<circle cx="8" cy="6.2" r="3.6"/><path d="M6 9.3L5 14L8 12.4L11 14L10 9.3"/>',
);

/** Key glyph for .env / secrets / certificates. */
const keyShield = strokeIcon(
  '<circle cx="5.5" cy="7.5" r="2.8"/><path d="M8.1 7.5H14M11.6 7.5V9.9M13.6 7.5V9.4"/>',
);

/** Diamond gem glyph for Ruby / Kotlin / Swift / Java. */
const gemDiamond = strokeIcon(
  '<path d="M4.5 2.8H11.5L14 6.2L8 13.4L2 6.2L4.5 2.8Z"/><path d="M2 6.2H14"/><path d="M5.5 6.2L8 13.4L10.5 6.2"/>',
);

/** Generic source-code brackets for C / C++ / C# / PHP / Dart / Lua. */
const codeBrackets = strokeIcon(
  '<path d="M5.4 4.2L2.4 8L5.4 11.8"/><path d="M10.6 4.2L13.6 8L10.6 11.8"/>',
);

/** Clean lined document for plain text / logs / fallback. */
const docText = fillIcon(
  '<path d="M5 1C3.89543 1 3 1.89543 3 3V13C3 14.1046 3.89543 15 5 15H11C12.1046 15 13 14.1046 13 13V5.41421C13 5.01639 12.842 4.63486 12.5607 4.35355L9.64645 1.43934C9.36514 1.15804 8.98361 1 8.58579 1H5ZM4 3C4 2.44772 4.44772 2 5 2H8V4.5C8 5.32843 8.67157 6 9.5 6H12V13C12 13.5523 11.5523 14 11 14H5C4.44772 14 4 13.5523 4 13V3ZM11.7929 5H9.5C9.22386 5 9 4.77614 9 4.5V2.20711L11.7929 5ZM5.5 8H10.5V9H5.5V8ZM5.5 10.5H9.2V11.5H5.5V10.5Z"/>',
);

/** Every inline SVG defined here, exported for SDK `findSvgIconProblem` unit validation. */
export const ALL_FILE_ICON_SVGS: Readonly<Record<string, Codicon>> = {
  tsBadge,
  jsBadge,
  jsxAtom,
  jsonBraces,
  packageBox,
  lockShield,
  markdownDoc,
  readmeBook,
  pythonGlyph,
  rustGear,
  goBolt,
  htmlCode,
  cssStyle,
  vueChevron,
  yamlSliders,
  terminalPrompt,
  dockerBlocks,
  gitFile,
  databaseCyl,
  testFlask,
  imageFrame,
  archiveZip,
  licenseCert,
  keyShield,
  gemDiamond,
  codeBrackets,
  docText,
  folder: codicon.folder,
  folderOpened: codicon.folderOpened,
};

export interface FileIconSpec {
  icon: Codicon;
  color: string;
  category: string;
}

export interface FolderIconSpec {
  icon: Codicon;
  color: string;
}

interface Rule {
  icon: Codicon;
  dark: string;
  light: string;
  category: string;
}

const pick = (rule: Rule, dark: boolean): FileIconSpec => ({
  icon: rule.icon,
  color: dark ? rule.dark : rule.light,
  category: rule.category,
});

const RULES = {
  typescript: { icon: tsBadge, dark: "#519ABA", light: "#1F6FA5", category: "typescript" },
  dts: { icon: tsBadge, dark: "#79C0FF", light: "#0969DA", category: "dts" },
  tsx: { icon: jsxAtom, dark: "#61DAFB", light: "#087EA4", category: "tsx" },
  jsx: { icon: jsxAtom, dark: "#F5C542", light: "#B57B00", category: "jsx" },
  javascript: { icon: jsBadge, dark: "#F1E05A", light: "#A67C00", category: "javascript" },
  json: { icon: jsonBraces, dark: "#E5C07B", light: "#9A6700", category: "json" },
  tsconfig: { icon: jsonBraces, dark: "#519ABA", light: "#1F6FA5", category: "tsconfig" },
  pkg: { icon: packageBox, dark: "#8CC84B", light: "#2E7D32", category: "package" },
  lock: { icon: lockShield, dark: "#D4A72C", light: "#8A6D1B", category: "lock" },
  markdown: { icon: markdownDoc, dark: "#6CB6FF", light: "#0969DA", category: "markdown" },
  readme: { icon: readmeBook, dark: "#58A6FF", light: "#0550AE", category: "readme" },
  python: { icon: pythonGlyph, dark: "#4DA6FF", light: "#2563EB", category: "python" },
  rust: { icon: rustGear, dark: "#DEA584", light: "#C2410C", category: "rust" },
  go: { icon: goBolt, dark: "#29BEB0", light: "#0284C7", category: "go" },
  html: { icon: htmlCode, dark: "#F06543", light: "#C2410C", category: "html" },
  css: { icon: cssStyle, dark: "#A371F7", light: "#7C3AED", category: "css" },
  scss: { icon: cssStyle, dark: "#F778BA", light: "#C81E6E", category: "scss" },
  vue: { icon: vueChevron, dark: "#41B883", light: "#15803D", category: "vue" },
  svelte: { icon: vueChevron, dark: "#FF5C35", light: "#D9380F", category: "svelte" },
  yaml: { icon: yamlSliders, dark: "#F47067", light: "#CF222E", category: "yaml" },
  config: { icon: yamlSliders, dark: "#C084FC", light: "#7E22CE", category: "config" },
  xml: { icon: htmlCode, dark: "#E39F48", light: "#B45309", category: "xml" },
  shell: { icon: terminalPrompt, dark: "#4EC9B0", light: "#15803D", category: "shell" },
  docker: { icon: dockerBlocks, dark: "#38BDF8", light: "#0284C7", category: "docker" },
  git: { icon: gitFile, dark: "#F14E32", light: "#CF222E", category: "git" },
  database: { icon: databaseCyl, dark: "#F472B6", light: "#BE185D", category: "database" },
  test: { icon: testFlask, dark: "#34D399", light: "#059669", category: "test" },
  image: { icon: imageFrame, dark: "#2DD4BF", light: "#0D9488", category: "image" },
  svg: { icon: imageFrame, dark: "#FBBF24", light: "#C27803", category: "svg" },
  archive: { icon: archiveZip, dark: "#F59E0B", light: "#B45309", category: "archive" },
  pdf: { icon: docText, dark: "#F87171", light: "#DC2626", category: "pdf" },
  license: { icon: licenseCert, dark: "#EAB308", light: "#A16207", category: "license" },
  env: { icon: keyShield, dark: "#FACC15", light: "#B45309", category: "env" },
  c: { icon: codeBrackets, dark: "#60A5FA", light: "#2563EB", category: "c" },
  cpp: { icon: codeBrackets, dark: "#F472B6", light: "#C81E6E", category: "cpp" },
  csharp: { icon: cssStyle, dark: "#4ADE80", light: "#15803D", category: "csharp" },
  java: { icon: gemDiamond, dark: "#FB923C", light: "#C2410C", category: "java" },
  kotlin: { icon: gemDiamond, dark: "#A78BFA", light: "#6D28D9", category: "kotlin" },
  swift: { icon: gemDiamond, dark: "#FB7185", light: "#E11D48", category: "swift" },
  ruby: { icon: gemDiamond, dark: "#F87171", light: "#DC2626", category: "ruby" },
  php: { icon: codeBrackets, dark: "#A78BFA", light: "#6D28D9", category: "php" },
  text: { icon: docText, dark: "#94A3B8", light: "#64748B", category: "text" },
} as const satisfies Record<string, Rule>;

const EXACT_NAMES: Readonly<Record<string, Rule>> = {
  "package.json": RULES.pkg,
  "package-lock.json": RULES.lock,
  "pnpm-lock.yaml": RULES.lock,
  "yarn.lock": RULES.lock,
  "bun.lock": RULES.lock,
  "bun.lockb": RULES.lock,
  "cargo.toml": RULES.rust,
  "cargo.lock": RULES.lock,
  "go.mod": RULES.go,
  "go.sum": RULES.lock,
  "pyproject.toml": RULES.python,
  "poetry.lock": RULES.lock,
  "uv.lock": RULES.lock,
  "gemfile": RULES.ruby,
  "gemfile.lock": RULES.lock,
  "makefile": RULES.shell,
  "justfile": RULES.shell,
  "dockerfile": RULES.docker,
  ".dockerignore": RULES.docker,
  ".gitignore": RULES.git,
  ".gitattributes": RULES.git,
  ".gitmodules": RULES.git,
  ".gitkeep": RULES.git,
  ".editorconfig": RULES.config,
  ".npmrc": RULES.config,
  ".nvmrc": RULES.config,
  ".prettierrc": RULES.config,
  ".eslintrc": RULES.config,
  "paseo-plugin.json": RULES.pkg,
};

const EXTENSIONS: Readonly<Record<string, Rule>> = {
  ts: RULES.typescript,
  mts: RULES.typescript,
  cts: RULES.typescript,
  tsx: RULES.tsx,
  jsx: RULES.jsx,
  js: RULES.javascript,
  mjs: RULES.javascript,
  cjs: RULES.javascript,
  json: RULES.json,
  jsonc: RULES.json,
  json5: RULES.json,
  jsonl: RULES.json,
  md: RULES.markdown,
  mdx: RULES.markdown,
  markdown: RULES.markdown,
  py: RULES.python,
  pyi: RULES.python,
  ipynb: RULES.python,
  rs: RULES.rust,
  go: RULES.go,
  html: RULES.html,
  htm: RULES.html,
  astro: RULES.html,
  css: RULES.css,
  scss: RULES.scss,
  sass: RULES.scss,
  less: RULES.css,
  styl: RULES.scss,
  vue: RULES.vue,
  svelte: RULES.svelte,
  yml: RULES.yaml,
  yaml: RULES.yaml,
  toml: RULES.config,
  ini: RULES.config,
  conf: RULES.config,
  cfg: RULES.config,
  properties: RULES.config,
  xml: RULES.xml,
  plist: RULES.xml,
  sh: RULES.shell,
  bash: RULES.shell,
  zsh: RULES.shell,
  fish: RULES.shell,
  ps1: RULES.shell,
  bat: RULES.shell,
  cmd: RULES.shell,
  sql: RULES.database,
  sqlite: RULES.database,
  db: RULES.database,
  prisma: RULES.database,
  graphql: RULES.database,
  gql: RULES.database,
  c: RULES.c,
  h: RULES.c,
  cpp: RULES.cpp,
  cc: RULES.cpp,
  cxx: RULES.cpp,
  hpp: RULES.cpp,
  hh: RULES.cpp,
  cs: RULES.csharp,
  java: RULES.java,
  gradle: RULES.java,
  kt: RULES.kotlin,
  kts: RULES.kotlin,
  swift: RULES.swift,
  rb: RULES.ruby,
  erb: RULES.ruby,
  php: RULES.php,
  lua: RULES.c,
  dart: RULES.go,
  png: RULES.image,
  jpg: RULES.image,
  jpeg: RULES.image,
  gif: RULES.image,
  webp: RULES.image,
  ico: RULES.image,
  avif: RULES.image,
  bmp: RULES.image,
  svg: RULES.svg,
  zip: RULES.archive,
  tar: RULES.archive,
  gz: RULES.archive,
  tgz: RULES.archive,
  bz2: RULES.archive,
  xz: RULES.archive,
  "7z": RULES.archive,
  rar: RULES.archive,
  wasm: RULES.archive,
  pdf: RULES.pdf,
  pem: RULES.env,
  key: RULES.env,
  crt: RULES.env,
  cer: RULES.env,
  p12: RULES.env,
  lock: RULES.lock,
  txt: RULES.text,
  log: RULES.text,
};

const TEST_FILE = /\.(test|spec)\.[a-z0-9]+$/i;

/** Resolves a distinctive vector icon and dark/light calibrated color for any file path. */
export function resolveFileIcon(filePath: string, dark: boolean): FileIconSpec {
  const normalized = filePath.replace(/\\/g, "/");
  const slash = normalized.lastIndexOf("/");
  const base = (slash === -1 ? normalized : normalized.slice(slash + 1)).toLowerCase();

  const exact = Object.hasOwn(EXACT_NAMES, base) ? EXACT_NAMES[base] : undefined;
  if (exact) return pick(exact, dark);

  if (base === ".env" || base.startsWith(".env.")) return pick(RULES.env, dark);
  if (base.startsWith("dockerfile.") || base === "docker-compose.yml" || base === "docker-compose.yaml" || base === "compose.yml" || base === "compose.yaml") {
    return pick(RULES.docker, dark);
  }
  if (base === "readme" || base.startsWith("readme.") || base.startsWith("overview.") || base.startsWith("changelog.")) {
    return pick(RULES.readme, dark);
  }
  if (base === "license" || base.startsWith("license.") || base === "copying" || base.startsWith("copying.")) {
    return pick(RULES.license, dark);
  }
  if (/^(ts|js)config(\..+)?\.json$/i.test(base)) return pick(RULES.tsconfig, dark);
  if (/^(eslint|prettier|vite|vitest|webpack|rollup|playwright|babel|postcss|tailwind)\.config\.[a-z0-9]+$/i.test(base) || base.startsWith(".eslintrc") || base.startsWith(".prettierrc")) {
    return pick(RULES.config, dark);
  }
  if (TEST_FILE.test(base)) return pick(RULES.test, dark);
  if (base.endsWith(".d.ts") || base.endsWith(".d.mts") || base.endsWith(".d.cts")) return pick(RULES.dts, dark);

  const dot = base.lastIndexOf(".");
  if (dot > 0 && dot < base.length - 1) {
    const ext = base.slice(dot + 1);
    const byExt = Object.hasOwn(EXTENSIONS, ext) ? EXTENSIONS[ext] : undefined;
    if (byExt) return pick(byExt, dark);
  }
  return pick(RULES.text, dark);
}

const FOLDER_COLORS: Readonly<Record<string, { dark: string; light: string }>> = {
  src: { dark: "#6CB6FF", light: "#1F6FA5" },
  lib: { dark: "#6CB6FF", light: "#1F6FA5" },
  app: { dark: "#6CB6FF", light: "#1F6FA5" },
  packages: { dark: "#8CC84B", light: "#2E7D32" },
  server: { dark: "#818CF8", light: "#4F46E5" },
  api: { dark: "#818CF8", light: "#4F46E5" },
  client: { dark: "#38BDF8", light: "#0284C7" },
  ui: { dark: "#38BDF8", light: "#0284C7" },
  views: { dark: "#38BDF8", light: "#0284C7" },
  components: { dark: "#38BDF8", light: "#0284C7" },
  shared: { dark: "#E5C07B", light: "#9A6700" },
  core: { dark: "#E5C07B", light: "#9A6700" },
  state: { dark: "#C084FC", light: "#7E22CE" },
  test: { dark: "#34D399", light: "#059669" },
  tests: { dark: "#34D399", light: "#059669" },
  e2e: { dark: "#34D399", light: "#059669" },
  __tests__: { dark: "#34D399", light: "#059669" },
  docs: { dark: "#60A5FA", light: "#2563EB" },
  locales: { dark: "#F472B6", light: "#BE185D" },
  i18n: { dark: "#F472B6", light: "#BE185D" },
  assets: { dark: "#2DD4BF", light: "#0D9488" },
  media: { dark: "#2DD4BF", light: "#0D9488" },
  public: { dark: "#2DD4BF", light: "#0D9488" },
  scripts: { dark: "#C084FC", light: "#7E22CE" },
  preview: { dark: "#C084FC", light: "#7E22CE" },
  ".github": { dark: "#A78BFA", light: "#6D28D9" },
  ".claude": { dark: "#A78BFA", light: "#6D28D9" },
};

const DEFAULT_FOLDER_COLOR = { dark: "#9AA5B4", light: "#64748B" };

/** Resolves a semantic tint for a folder row (handling compact chains like `client/views/changes`). */
export function resolveFolderIcon(folderName: string, expanded: boolean, dark: boolean): FolderIconSpec {
  const parts = folderName.replace(/\\/g, "/").split("/").filter(Boolean);
  let palette = DEFAULT_FOLDER_COLOR;
  for (let i = parts.length - 1; i >= 0; i--) {
    const key = parts[i].toLowerCase();
    const match = Object.hasOwn(FOLDER_COLORS, key) ? FOLDER_COLORS[key] : undefined;
    if (match) {
      palette = match;
      break;
    }
  }
  return {
    icon: expanded ? codicon.folderOpened : codicon.folder,
    color: dark ? palette.dark : palette.light,
  };
}
