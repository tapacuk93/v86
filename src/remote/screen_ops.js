// Shared by screen_host.js (machine side) and screen_view.js (viewer side).

export const TILE_W = 64;
export const TILE_H = 16;

// screen ops
export const OP_SET_MODE = 1;
export const OP_CLEAR_TEXT_STATE = 2;
export const OP_SET_SIZE_TEXT = 3;
export const OP_SET_SIZE_GRAPHICAL = 4;
export const OP_SET_FONT_PAGE = 5;
export const OP_CLEAR_SCREEN = 6;
export const OP_CURSOR = 7;
export const OP_CURSOR_SCANLINE = 8;
export const OP_FONT = 9;
