/** Host-independent artwork for text encoders, inline HTML and bundle icons. */
export const niwaSymbol = "◈";
export const niwaFrames = ["◇", "◈", "◆", "◈"] as const;
export const niwaFrame = (tick: number) => niwaFrames[Math.floor(tick) % niwaFrames.length]!;

// Two folded leaves around a diamond seed. Use a local paint server only.
export const niwaLeaves =
  "M32 3 61 32 46 47V36L50 32 32 14 24 22V11ZM32 61 3 32 18 17V28L14 32 32 50 40 42V53Z";
export const niwaSeed = "M32 21 43 32 32 43 21 32Z";
export function niwaSvg(kind: "app" | "mark" | "mono" = "app", inline = false) {
  const mono = kind === "mono";
  const bg = kind === "app" ? '<rect width="64" height="64" rx="15" fill="#0B1220"/>' : "";
  const gradient = mono
    ? ""
    : '<defs><linearGradient id="niwa-sky" x2="0" y2="1"><stop stop-color="#93D2FF"/><stop offset=".5" stop-color="#68C0FF"/><stop offset="1" stop-color="#3DAEFF"/></linearGradient></defs>';
  const attrs = inline
    ? 'aria-hidden="true" width="26" height="26"'
    : 'xmlns="http://www.w3.org/2000/svg" width="512" height="512"';
  return `<svg ${attrs} viewBox="0 0 64 64">${bg}${gradient}<g${bg ? ' transform="translate(4 4) scale(.875)"' : ""}><path fill="${mono ? "currentColor" : "url(#niwa-sky)"}" d="${niwaLeaves}"/><path fill="${mono ? "currentColor" : "#1CCDD2"}" d="${niwaSeed}"/></g></svg>`;
}
export const niwaFavicon = () => "data:image/svg+xml," + encodeURIComponent(niwaSvg());
export const niwaIconLink = () => `<link rel="icon" type="image/svg+xml" href="${niwaFavicon()}" />`;
