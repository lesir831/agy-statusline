import { sanitizeTerminalText } from './format.js';

export const ANSI_COLORS = {
  gray: '\x1b[90m',
  blue: '\x1b[34m',
  magenta: '\x1b[35m',
  yellow: '\x1b[33m',
  cyan: '\x1b[36m',
  green: '\x1b[32m',
  red: '\x1b[31m',
};

// Refined 256-color dark palette (colorblind-friendly high-contrast luminance hierarchy)
export const PALETTE_256 = {
  green: '\x1b[38;5;78m',     // crisp mint-emerald
  blue: '\x1b[38;5;75m',      // clear sky blue
  cyan: '\x1b[38;5;81m',      // luminous ice cyan
  magenta: '\x1b[38;5;141m',  // soft lavender-violet
  yellow: '\x1b[38;5;215m',   // warm amber-gold
  red: '\x1b[38;5;203m',      // soft coral red
  gray: '\x1b[38;5;244m',     // balanced slate gray
  text: '\x1b[38;5;252m',     // soft bright white
  subtext: '\x1b[38;5;248m',  // secondary light slate
  muted: '\x1b[38;5;243m',    // dim metadata slate
  faint: '\x1b[38;5;239m',    // ultra-subtle dot / track
  // Dark-tinted mode pills (subtle dark wash bg + luminous bold text)
  pillAuto: '\x1b[48;5;58m\x1b[38;5;221m\x1b[1m',
  pillPlan: '\x1b[48;5;54m\x1b[38;5;183m\x1b[1m',
  pillYolo: '\x1b[48;5;52m\x1b[38;5;210m\x1b[1m',
  pillEdits: '\x1b[48;5;23m\x1b[38;5;117m\x1b[1m',
  pillDefault: '\x1b[48;5;237m\x1b[38;5;250m\x1b[1m',
};

const UNICODE_GLYPHS = {
  spark: '✦',
  dotFull: '●',
  dotHalf: '◐',
  dotEmpty: '○',
  thinBar: '━',
  thinEmpty: '─',
  dot: '·',
  vbar: '│',
  ellipsis: '…',
};

const ASCII_GLYPHS = {
  spark: '*',
  dotFull: '*',
  dotHalf: '~',
  dotEmpty: '!',
  thinBar: '=',
  thinEmpty: '-',
  dot: '.',
  vbar: '|',
  ellipsis: '...',
};

const NERD_ICONS = {
  dir: '󰉋 ',
  branch: ' ',
  token: '󰚩 ',
  ctx: '󱔐 ',
  model: '󰚗 ',
  speed: '󱐋 ',
  ttft: '󰔟 ',
};

const UNICODE_ICONS = {
  dir: '📁 ',
  branch: '⎇ ',
  token: '⚿ ',
  ctx: '⛁ ',
  model: '🤖 ',
  speed: '⚡ ',
  ttft: '⏱ ',
};

const ASCII_ICONS = {
  dir: '',
  branch: 'git:',
  token: 'tok ',
  ctx: 'ctx ',
  model: '[M] ',
  speed: 'spd ',
  ttft: '',
};

const ICON_KEYS = ['dir', 'branch', 'token', 'ctx', 'model', 'speed', 'ttft'];

/**
 * Resolve ANSI colors, glyphs, and icons for the current configuration and terminal capability.
 * Supports refined 256-color dark palette with graceful 16-color fallback, plus
 * Nerd Font > Unicode > ASCII icon sets with sanitized `config.icons` overrides.
 *
 * @param {Object} [config]
 * @param {boolean} [unicode]
 * @returns {{
 *   use256: boolean,
 *   unicode: boolean,
 *   useNerd: boolean,
 *   reset: string,
 *   bold: string,
 *   dim: string,
 *   colors: Object,
 *   glyphs: Object,
 *   icons: Object,
 * }}
 */
export function resolveTheme(config = {}, unicode) {
  const display = config?.display || {};
  const themeConfig = config?.theme || {};

  const useUnicode = typeof unicode === 'boolean'
    ? unicode
    : (typeof display.unicode === 'boolean' ? display.unicode : true);
  const use256 = display.colorDepth !== 16;
  const useNerd = useUnicode && display.useNerdFonts !== false;

  const reset = '\x1b[0m';
  const bold = '\x1b[1m';
  const dim = '\x1b[2m';

  const colorTable = use256 ? PALETTE_256 : ANSI_COLORS;

  const getThemeColor = (key, defaultName) => {
    const name = themeConfig[key] || defaultName;
    return colorTable[name] || ANSI_COLORS[name] || colorTable[defaultName] || ANSI_COLORS[defaultName];
  };

  const green = getThemeColor('primary', 'green');
  const gray = getThemeColor('secondary', 'gray');
  const yellow = getThemeColor('warning', 'yellow');
  const red = getThemeColor('critical', 'red');
  const blue = colorTable.blue || ANSI_COLORS.blue;
  const magenta = colorTable.magenta || ANSI_COLORS.magenta;
  const cyan = colorTable.cyan || ANSI_COLORS.cyan;

  const colors = {
    green,
    gray,
    yellow,
    red,
    blue,
    magenta,
    cyan,
    text: use256 ? PALETTE_256.text : '',
    subtext: use256 ? PALETTE_256.subtext : gray,
    muted: use256 ? PALETTE_256.muted : gray,
    faint: use256 ? PALETTE_256.faint : gray,
    pillAuto: use256 ? PALETTE_256.pillAuto : `${yellow}${bold}`,
    pillPlan: use256 ? PALETTE_256.pillPlan : `${magenta}${bold}`,
    pillYolo: use256 ? PALETTE_256.pillYolo : `${red}${bold}`,
    pillEdits: use256 ? PALETTE_256.pillEdits : `${cyan}${bold}`,
    pillDefault: use256 ? PALETTE_256.pillDefault : `${yellow}${bold}`,
  };

  const glyphs = useUnicode ? { ...UNICODE_GLYPHS } : { ...ASCII_GLYPHS };

  const baseIcons = useNerd
    ? NERD_ICONS
    : useUnicode
      ? UNICODE_ICONS
      : ASCII_ICONS;
  const icons = { ...baseIcons };

  if (config?.icons && typeof config.icons === 'object') {
    for (const key of ICON_KEYS) {
      if (config.icons[key] !== undefined) {
        icons[key] = sanitizeTerminalText(config.icons[key], 8);
      }
    }
  }

  return {
    use256,
    unicode: useUnicode,
    useNerd,
    reset,
    bold,
    dim,
    colors,
    glyphs,
    icons,
  };
}
