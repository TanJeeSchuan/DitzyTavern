const HUES = [15, 45, 75, 115, 155, 195, 345];

/** A Participant's own muted hue, the same wherever the name appears. The list skips the blues and violets that action text uses. */
export const identityHue = (name: string) =>
	HUES[[...name.trim()].reduce((sum, char) => (sum * 31 + (char.codePointAt(0) ?? 0)) >>> 0, 7) % HUES.length] ?? 31;
