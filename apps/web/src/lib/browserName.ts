/** "Windows · Whale 4" for a browser's user agent, which says "Mozilla" and four other names first. */
export function browserName(ua: string): string {
  const os = /Android/.test(ua) ? "Android" : /iPhone|iPad|iPod/.test(ua) ? "iOS" : /Windows/.test(ua) ? "Windows" : /CrOS/.test(ua) ? "ChromeOS" : /Mac OS X/.test(ua) ? "macOS" : /Linux/.test(ua) ? "Linux" : "";
  // The more special names first: every one of them also says Chrome or Safari.
  const names: [RegExp, string][] = [[/Whale\/(\d+)/, "Whale"], [/Edg(?:A|iOS)?\/(\d+)/, "Edge"], [/OPR\/(\d+)/, "Opera"], [/SamsungBrowser\/(\d+)/, "Samsung Internet"], [/(?:Firefox|FxiOS)\/(\d+)/, "Firefox"], [/(?:Chrome|CriOS)\/(\d+)/, "Chrome"], [/Version\/(\d+).*Safari/, "Safari"]];
  for (const [re, name] of names) {
    const m = re.exec(ua);
    if (m) return [os, `${name} ${m[1]}`].filter(Boolean).join(" · ");
  }
  return os || ua.slice(0, 60);
}
