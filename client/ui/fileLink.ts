// A Markdown link to a file, written the way Paseo reads a link to an absolute path: it takes the link's address as a
// URL path and decodes it, and ignores an address with a space in it. Each part of the path is encoded, brackets too,
// so that no name can end the link or change its meaning. Used by ui/FileOpener.tsx; adapted from upstream's
// client/fileLink.ts. Pure: unit-tested.

const part = (name: string) => encodeURIComponent(name).replace(/[()]/g, (bracket) => `%${bracket.charCodeAt(0).toString(16).toUpperCase()}`);

/** Keep a Windows drive designator outside URI encoding and normalize its separators. */
export function fileLink(path: string): string {
  const drive = /^([A-Za-z]:)[\\/](.*)$/.exec(path);
  if (drive) {
    const rest = drive[2].replaceAll("\\", "/");
    return `[open](${drive[1]}/${rest.split("/").map(part).join("/")})`;
  }
  return `[open](${path.split("/").map(part).join("/")})`;
}
