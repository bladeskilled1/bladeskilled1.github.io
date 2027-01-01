export const ACTIONS = {
  play: "Play or pause", stop: "Pause", faster: "Play, then faster", secondBack: "Back 1 second", secondOn: "Forward 1 second",
  frameBack: "Previous frame", frameOn: "Next frame", fiveBack: "Back 5 frames", fiveOn: "Forward 5 frames",
  start: "Go to start", end: "Go to end", editBack: "Previous cut", editOn: "Next cut",
  split: "Split at playhead", trimStart: "Trim start to playhead", trimEnd: "Trim end to playhead",
  remove: "Delete", ripple: "Ripple delete", nudgeBack: "Move audio 1 frame left", nudgeOn: "Move audio 1 frame right",
  nudgeFarBack: "Move audio 5 frames left", nudgeFarOn: "Move audio 5 frames right", detach: "Detach audio", whole: "Restore the whole video",
  undo: "Undo", redo: "Redo", all: "Select all", none: "Select nothing", rename: "Rename clip",
  snap: "Snapping", zoomIn: "Zoom in", zoomOut: "Zoom out", fit: "Fit timeline", mute: "Mute playback", add: "Add audio", saveFrame: "Save frame as PNG", render: "Render", keys: "Shortcuts",
} as const;
export type Action = keyof typeof ACTIONS;
export type Keymap = Record<Action, string[]>;

const shared = { play: ["Space"], undo: ["Ctrl+Z"], redo: ["Ctrl+Shift+Z", "Ctrl+Y"], all: ["Ctrl+A"], faster: ["L"], secondBack: ["J"], keys: ["F1"] };
const fill = (keys: Partial<Keymap>): Keymap =>
  ({ ...Object.fromEntries(Object.keys(ACTIONS).map((action) => [action, []])), ...shared, ...keys }) as unknown as Keymap;

export const PRESETS: Record<string, Keymap> = {
  interpolini: fill({
    play: ["Space", "K"], secondBack: ["J", "Shift+Left"], secondOn: ["Shift+Right"], frameBack: ["Left"], frameOn: ["Right"], start: ["Home"], end: ["End"],
    editBack: ["["], editOn: ["]"], split: ["S", "Ctrl+K", "Ctrl+B"], trimStart: ["I"], trimEnd: ["O"], remove: ["Delete", "Backspace"], ripple: ["Shift+Delete"],
    nudgeBack: [","], nudgeOn: ["."], nudgeFarBack: ["Shift+,"], nudgeFarOn: ["Shift+."], detach: ["D"], whole: ["X"], none: ["Escape"], rename: ["F2"],
    snap: ["N"], zoomIn: ["Ctrl+="], zoomOut: ["Ctrl+-"], fit: ["\\"], mute: ["M"], add: ["Ctrl+I"], render: ["Ctrl+Shift+E"], saveFrame: ["Ctrl+S"] }),
  "VEGAS Pro": fill({
    play: ["Space", "Enter"], stop: ["K"], frameBack: ["Alt+Left"], frameOn: ["Alt+Right"], secondOn: ["Right"], secondBack: ["J", "Left"],
    start: ["Ctrl+Home", "W", "Home"], end: ["Ctrl+End", "End"], editBack: ["Ctrl+Alt+Left"], editOn: ["Ctrl+Alt+Right"], split: ["S"],
    trimStart: ["Alt+["], trimEnd: ["Alt+]"], remove: ["Delete"], ripple: ["Shift+Delete"], nudgeBack: ["Num1"], nudgeOn: ["Num3"],
    nudgeFarBack: ["Num4"], nudgeFarOn: ["Num6"], detach: ["U"], none: ["Ctrl+Shift+A", "Escape"], rename: ["F2"], snap: ["F8"],
    zoomIn: ["Up"], zoomOut: ["Down"], fit: ["Ctrl+Down"], mute: ["Z"], add: ["Ctrl+I"], render: ["Ctrl+M"], saveFrame: ["Ctrl+S"] }),
  "Premiere Pro": fill({
    stop: ["K"], frameBack: ["Left"], frameOn: ["Right"], fiveBack: ["Shift+Left"], fiveOn: ["Shift+Right"], start: ["Home"], end: ["End"],
    editBack: ["Up"], editOn: ["Down"], split: ["Ctrl+K", "Ctrl+Shift+K"], trimStart: ["Q", "I"], trimEnd: ["W", "O"], remove: ["Delete", "Backspace"],
    ripple: ["Shift+Delete"], nudgeBack: ["Alt+Left"], nudgeOn: ["Alt+Right"], nudgeFarBack: ["Alt+Shift+Left"], nudgeFarOn: ["Alt+Shift+Right"],
    detach: ["Ctrl+L"], none: ["Ctrl+Shift+A", "Escape"], rename: ["F2"], snap: ["S"], zoomIn: ["="], zoomOut: ["-"], fit: ["\\"],
    add: ["Ctrl+I"], render: ["Ctrl+M"], saveFrame: ["Ctrl+Shift+E"] }),
};

const CODES: Record<string, string> = { BracketLeft: "[", BracketRight: "]", Comma: ",", Period: ".", Backslash: "\\", Equal: "=", Minus: "-", Space: "Space",
  Slash: "/", Semicolon: ";", Quote: "'", Backquote: "`" };
export function combo(event: Pick<KeyboardEvent, "key" | "code" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey">) {
  if (["Control", "Shift", "Alt", "Meta", "AltGraph"].includes(event.key)) return "";
  const name = /^Numpad\d$/.test(event.code) ? `Num${event.code.slice(6)}` : /^[a-z]$/i.test(event.key) ? event.key.toUpperCase()
    : CODES[event.code] ?? (/^(Key|Digit)/.test(event.code) ? event.code.replace(/^(Key|Digit)/, "") : event.key.replace("Arrow", ""));
  return `${event.ctrlKey || event.metaKey ? "Ctrl+" : ""}${event.altKey ? "Alt+" : ""}${event.shiftKey ? "Shift+" : ""}${name}`;
}
export const find = (keys: Keymap, pressed: string) => (Object.keys(ACTIONS) as Action[]).find((action) => keys[action].includes(pressed));
export function rebind(keys: Keymap, action: Action, pressed: string): Keymap {
  const next = Object.fromEntries(Object.entries(keys).map(([name, list]) => [name, list.filter((key) => key !== pressed)])) as Keymap;
  return { ...next, [action]: [pressed] };
}
export function cleanKeys(saved: any): { preset: string; keys: Keymap } {
  const preset = typeof saved?.preset === "string" && (Object.hasOwn(PRESETS, saved.preset) || saved.preset === "Custom") ? saved.preset : "interpolini";
  if (preset !== "Custom") return { preset, keys: PRESETS[preset] };
  return { preset, keys: Object.fromEntries(Object.entries(PRESETS.interpolini).map(([action, list]) => {
    const own = saved.keys?.[action];
    return [action, Array.isArray(own) && own.every((key) => typeof key === "string") ? own : list];
  })) as Keymap };
}
