/**
 * The app's icon: a shield (the broker guarding the App key) with a git branch inside, drawn for
 * light and dark dashboards. Kept as SVG text so it is easy to edit; the host needs base64 data
 * URIs, at most 32 KiB in total.
 */

function shield(stroke: string, fill: string): string {
  return [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">',
    `<path d="M32 4 8 13v17c0 15 10 26 24 30 14-4 24-15 24-30V13Z" fill="${fill}" stroke="${stroke}" stroke-width="3.5" stroke-linejoin="round"/>`,
    `<g fill="none" stroke="${stroke}" stroke-width="3.5" stroke-linecap="round">`,
    '<path d="M25 20v24"/><path d="M39 26c0 9-14 7-14 16"/>',
    "</g>",
    `<g fill="${fill}" stroke="${stroke}" stroke-width="3.5">`,
    '<circle cx="25" cy="20" r="4"/><circle cx="25" cy="44" r="4"/><circle cx="39" cy="24" r="4"/>',
    "</g>",
    "</svg>",
  ].join("");
}

function dataUri(svg: string): string {
  return `data:image/svg+xml;base64,${btoa(svg)}`;
}

export const ICON_LIGHT = shield("#1f2328", "#ffffff");
export const ICON_DARK = shield("#e6edf3", "#0d1117");

export const icons = [
  { src: dataUri(ICON_LIGHT), mimeType: "image/svg+xml", theme: "light" as const },
  { src: dataUri(ICON_DARK), mimeType: "image/svg+xml", theme: "dark" as const },
];
