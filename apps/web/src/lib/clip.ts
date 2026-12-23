/** At most `max` UTF-16 units, never half an emoji at the end. */
export const clip = (text: string, max: number): string => text.slice(0, max).replace(/[\uD800-\uDBFF]$/, "");
