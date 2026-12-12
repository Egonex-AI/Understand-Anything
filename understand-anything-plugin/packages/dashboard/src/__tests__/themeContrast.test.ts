import { describe, expect, it } from "vitest";
import { PRESETS } from "../themes/presets.ts";

// WCAG relative luminance for opaque sRGB colors.
function luminance(hex: string): number {
  const channels = [1, 3, 5].map((offset) => {
    const value = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

const backgrounds = ["root", "surface", "elevated", "panel"] as const;
const foregrounds = ["text-primary", "text-secondary", "text-muted"] as const;

describe("theme text contrast", () => {
  for (const preset of PRESETS) {
    for (const background of backgrounds) {
      for (const foreground of foregrounds) {
        it(`${preset.id}: ${foreground} on ${background} meets AA`, () => {
          const a = luminance(preset.colors[foreground]);
          const b = luminance(preset.colors[background]);
          expect((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)).toBeGreaterThanOrEqual(4.5);
        });
      }
    }
  }
});
