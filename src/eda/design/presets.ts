/**
 * LinEDA - 内置实测基准符号与封装几何模板 (presets)
 *
 * 所有内置预设的引脚号、极性方向与封装焊盘坐标均对齐 JEDEC 与立创官方库实测口径：
 * - `LED` / `LED0603`：pin 1 = A（阳极，+X 右侧），pin 2 = K（阴极，-X 左侧，丝印阴极杠在左侧）
 * - `DIODE` / `SMA`：pin 1 = K（阴极，-X 左侧），pin 2 = A（阳极，+X 右侧）
 * - `SOT223`（AMS1117-3.3 C6186）：pin 1=GND, 2=VOUT, 3=VIN, 4=TAB(VOUT)
 * - `USB_C_6P`（TYPE-C-31-M-12 C165948）：6 个官方电源/CC 合并焊盘 A1B12/A4B9/A5/B5/B4A9/B1A12
 *
 * 任何外部/系统库器件均可通过 `DesignComponentSpec.customPins` / `customPads` 注入真实客户端几何。
 */

import type { DesignPadSpec, DesignPinSpec } from "../../contracts/services/eda.ts";

export interface SymbolPreset {
  readonly name: string;
  readonly pins: readonly DesignPinSpec[];
}

export interface FootprintPreset {
  readonly name: string;
  readonly pads: readonly DesignPadSpec[];
}

const SYMBOL_PRESETS: Readonly<Record<string, SymbolPreset>> = {
  RES: {
    name: "RES",
    pins: [
      { number: "1", name: "1", x: -20, y: 0, rotation: 180, length: 10 },
      { number: "2", name: "2", x: 20, y: 0, rotation: 0, length: 10 }
    ]
  },
  CAP: {
    name: "CAP",
    pins: [
      { number: "1", name: "1", x: -20, y: 0, rotation: 180, length: 10 },
      { number: "2", name: "2", x: 20, y: 0, rotation: 0, length: 10 }
    ]
  },
  IND: {
    name: "IND",
    pins: [
      { number: "1", name: "1", x: -20, y: 0, rotation: 180, length: 10 },
      { number: "2", name: "2", x: 20, y: 0, rotation: 0, length: 10 }
    ]
  },
  LED: {
    name: "LED",
    pins: [
      { number: "1", name: "A", x: 20, y: 0, rotation: 0, length: 10 },
      { number: "2", name: "K", x: -20, y: 0, rotation: 180, length: 10 }
    ]
  },
  DIODE: {
    name: "DIODE",
    pins: [
      { number: "1", name: "K", x: -20, y: 0, rotation: 180, length: 10 },
      { number: "2", name: "A", x: 20, y: 0, rotation: 0, length: 10 }
    ]
  },
  AMS1117: {
    name: "AMS1117",
    pins: [
      { number: "3", name: "VIN", x: -40, y: 10, rotation: 180, length: 10 },
      { number: "2", name: "VOUT", x: 40, y: 10, rotation: 0, length: 10 },
      { number: "4", name: "TAB", x: 40, y: 0, rotation: 0, length: 10 },
      { number: "1", name: "GND", x: 0, y: -30, rotation: 270, length: 10 }
    ]
  },
  USB_C_6P: {
    name: "USB_C_6P",
    pins: [
      { number: "A4B9", name: "VBUS1", x: 40, y: 20, rotation: 0, length: 10 },
      { number: "B4A9", name: "VBUS2", x: 40, y: 10, rotation: 0, length: 10 },
      { number: "A5", name: "CC1", x: 40, y: 0, rotation: 0, length: 10 },
      { number: "B5", name: "CC2", x: 40, y: -10, rotation: 0, length: 10 },
      { number: "A1B12", name: "GND1", x: 40, y: -20, rotation: 0, length: 10 },
      { number: "B1A12", name: "GND2", x: 40, y: -30, rotation: 0, length: 10 }
    ]
  },
  HDR2: {
    name: "HDR2",
    pins: [
      { number: "1", name: "1", x: -20, y: 10, rotation: 180, length: 10 },
      { number: "2", name: "2", x: -20, y: 0, rotation: 180, length: 10 }
    ]
  },
  HDR3: {
    name: "HDR3",
    pins: [
      { number: "1", name: "1", x: -20, y: 10, rotation: 180, length: 10 },
      { number: "2", name: "2", x: -20, y: 0, rotation: 180, length: 10 },
      { number: "3", name: "3", x: -20, y: -10, rotation: 180, length: 10 }
    ]
  },
  HDR4: {
    name: "HDR4",
    pins: [
      { number: "1", name: "1", x: -20, y: 20, rotation: 180, length: 10 },
      { number: "2", name: "2", x: -20, y: 10, rotation: 180, length: 10 },
      { number: "3", name: "3", x: -20, y: 0, rotation: 180, length: 10 },
      { number: "4", name: "4", x: -20, y: -10, rotation: 180, length: 10 }
    ]
  },
  TEST_POINT: {
    name: "TEST_POINT",
    pins: [{ number: "1", name: "1", x: 0, y: 0, rotation: 0, length: 0 }]
  }
};

const FOOTPRINT_PRESETS: Readonly<Record<string, FootprintPreset>> = {
  R0603: {
    name: "R0603",
    pads: [
      { number: "1", x: -29.7, y: 0, width: 31.8, height: 34, layerId: 1, shape: "RECT" },
      { number: "2", x: 29.7, y: 0, width: 31.8, height: 34, layerId: 1, shape: "RECT" }
    ]
  },
  C0603: {
    name: "C0603",
    pads: [
      { number: "1", x: -29.7, y: 0, width: 31.8, height: 34, layerId: 1, shape: "RECT" },
      { number: "2", x: 29.7, y: 0, width: 31.8, height: 34, layerId: 1, shape: "RECT" }
    ]
  },
  L0603: {
    name: "L0603",
    pads: [
      { number: "1", x: -29.7, y: 0, width: 31.8, height: 34, layerId: 1, shape: "RECT" },
      { number: "2", x: 29.7, y: 0, width: 31.8, height: 34, layerId: 1, shape: "RECT" }
    ]
  },
  R0402: {
    name: "R0402",
    pads: [
      { number: "1", x: -19, y: 0, width: 23, height: 25, layerId: 1, shape: "RECT" },
      { number: "2", x: 19, y: 0, width: 23, height: 25, layerId: 1, shape: "RECT" }
    ]
  },
  C0402: {
    name: "C0402",
    pads: [
      { number: "1", x: -19, y: 0, width: 23, height: 25, layerId: 1, shape: "RECT" },
      { number: "2", x: 19, y: 0, width: 23, height: 25, layerId: 1, shape: "RECT" }
    ]
  },
  R0805: {
    name: "R0805",
    pads: [
      { number: "1", x: -39.4, y: 0, width: 43.3, height: 51.2, layerId: 1, shape: "RECT" },
      { number: "2", x: 39.4, y: 0, width: 43.3, height: 51.2, layerId: 1, shape: "RECT" }
    ]
  },
  C0805: {
    name: "C0805",
    pads: [
      { number: "1", x: -39.4, y: 0, width: 43.3, height: 51.2, layerId: 1, shape: "RECT" },
      { number: "2", x: 39.4, y: 0, width: 43.3, height: 51.2, layerId: 1, shape: "RECT" }
    ]
  },
  L0805: {
    name: "L0805",
    pads: [
      { number: "1", x: -39.4, y: 0, width: 43.3, height: 51.2, layerId: 1, shape: "RECT" },
      { number: "2", x: 39.4, y: 0, width: 43.3, height: 51.2, layerId: 1, shape: "RECT" }
    ]
  },
  R1206: {
    name: "R1206",
    pads: [
      { number: "1", x: -59.1, y: 0, width: 47.2, height: 66.9, layerId: 1, shape: "RECT" },
      { number: "2", x: 59.1, y: 0, width: 47.2, height: 66.9, layerId: 1, shape: "RECT" }
    ]
  },
  C1206: {
    name: "C1206",
    pads: [
      { number: "1", x: -59.1, y: 0, width: 47.2, height: 66.9, layerId: 1, shape: "RECT" },
      { number: "2", x: 59.1, y: 0, width: 47.2, height: 66.9, layerId: 1, shape: "RECT" }
    ]
  },
  L1206: {
    name: "L1206",
    pads: [
      { number: "1", x: -59.1, y: 0, width: 47.2, height: 66.9, layerId: 1, shape: "RECT" },
      { number: "2", x: 59.1, y: 0, width: 47.2, height: 66.9, layerId: 1, shape: "RECT" }
    ]
  },
  LED0603: {
    name: "LED0603",
    pads: [
      // 官方库 KT-0603R (C2286) 实测：pad 1 = A 在右侧 +29.5，pad 2 = K 在左侧 -29.5
      { number: "1", x: 29.5, y: 0, width: 31.8, height: 34, layerId: 1, shape: "RECT" },
      { number: "2", x: -29.5, y: 0, width: 31.8, height: 34, layerId: 1, shape: "RECT" }
    ]
  },
  LED0805: {
    name: "LED0805",
    pads: [
      { number: "1", x: 39.4, y: 0, width: 43.3, height: 51.2, layerId: 1, shape: "RECT" },
      { number: "2", x: -39.4, y: 0, width: 43.3, height: 51.2, layerId: 1, shape: "RECT" }
    ]
  },
  SOD123: {
    name: "SOD123",
    pads: [
      { number: "1", x: -63.0, y: 0, width: 39.4, height: 47.2, layerId: 1, shape: "RECT" },
      { number: "2", x: 63.0, y: 0, width: 39.4, height: 47.2, layerId: 1, shape: "RECT" }
    ]
  },
  SMA: {
    name: "SMA",
    pads: [
      { number: "1", x: -78.74, y: 0, width: 98.4, height: 70.9, layerId: 1, shape: "RECT" },
      { number: "2", x: 78.74, y: 0, width: 98.4, height: 70.9, layerId: 1, shape: "RECT" }
    ]
  },
  SMB: {
    name: "SMB",
    pads: [
      { number: "1", x: -86.6, y: 0, width: 86.6, height: 98.4, layerId: 1, shape: "RECT" },
      { number: "2", x: 86.6, y: 0, width: 86.6, height: 98.4, layerId: 1, shape: "RECT" }
    ]
  },
  SMC: {
    name: "SMC",
    pads: [
      { number: "1", x: -126.0, y: 0, width: 102.4, height: 126.0, layerId: 1, shape: "RECT" },
      { number: "2", x: 126.0, y: 0, width: 102.4, height: 126.0, layerId: 1, shape: "RECT" }
    ]
  },
  SOT23: {
    name: "SOT23",
    pads: [
      { number: "1", x: -37.4, y: -43.3, width: 27.6, height: 43.3, layerId: 1, shape: "RECT" },
      { number: "2", x: 37.4, y: -43.3, width: 27.6, height: 43.3, layerId: 1, shape: "RECT" },
      { number: "3", x: 0, y: 43.3, width: 27.6, height: 43.3, layerId: 1, shape: "RECT" }
    ]
  },
  SOT23_5: {
    name: "SOT23_5",
    pads: [
      { number: "1", x: -37.4, y: -47.2, width: 23.6, height: 43.3, layerId: 1, shape: "RECT" },
      { number: "2", x: 0, y: -47.2, width: 23.6, height: 43.3, layerId: 1, shape: "RECT" },
      { number: "3", x: 37.4, y: -47.2, width: 23.6, height: 43.3, layerId: 1, shape: "RECT" },
      { number: "4", x: 37.4, y: 47.2, width: 23.6, height: 43.3, layerId: 1, shape: "RECT" },
      { number: "5", x: -37.4, y: 47.2, width: 23.6, height: 43.3, layerId: 1, shape: "RECT" }
    ]
  },
  SOIC8: {
    name: "SOIC8",
    pads: [
      { number: "1", x: -106.3, y: 75, width: 63.0, height: 27.6, layerId: 1, shape: "RECT" },
      { number: "2", x: -106.3, y: 25, width: 63.0, height: 27.6, layerId: 1, shape: "RECT" },
      { number: "3", x: -106.3, y: -25, width: 63.0, height: 27.6, layerId: 1, shape: "RECT" },
      { number: "4", x: -106.3, y: -75, width: 63.0, height: 27.6, layerId: 1, shape: "RECT" },
      { number: "5", x: 106.3, y: -75, width: 63.0, height: 27.6, layerId: 1, shape: "RECT" },
      { number: "6", x: 106.3, y: -25, width: 63.0, height: 27.6, layerId: 1, shape: "RECT" },
      { number: "7", x: 106.3, y: 25, width: 63.0, height: 27.6, layerId: 1, shape: "RECT" },
      { number: "8", x: 106.3, y: 75, width: 63.0, height: 27.6, layerId: 1, shape: "RECT" }
    ]
  },
  SOT223: {
    name: "SOT223",
    pads: [
      { number: "1", x: -90.5, y: -116.9, width: 43.3, height: 98.4, layerId: 1, shape: "RECT" },
      { number: "2", x: 0, y: -116.9, width: 43.3, height: 98.4, layerId: 1, shape: "RECT" },
      { number: "3", x: 90.5, y: -116.9, width: 43.3, height: 98.4, layerId: 1, shape: "RECT" },
      { number: "4", x: 0, y: 116.9, width: 141.7, height: 92.1, layerId: 1, shape: "RECT" }
    ]
  },
  USB_C_6P: {
    name: "USB_C_6P",
    pads: [
      { number: "A1B12", x: -102.4, y: 80, width: 23.6, height: 55.1, layerId: 1, shape: "RECT" },
      { number: "A4B9", x: -63.0, y: 80, width: 23.6, height: 55.1, layerId: 1, shape: "RECT" },
      { number: "A5", x: -19.7, y: 80, width: 15.7, height: 55.1, layerId: 1, shape: "RECT" },
      { number: "B5", x: 19.7, y: 80, width: 15.7, height: 55.1, layerId: 1, shape: "RECT" },
      { number: "B4A9", x: 63.0, y: 80, width: 23.6, height: 55.1, layerId: 1, shape: "RECT" },
      { number: "B1A12", x: 102.4, y: 80, width: 23.6, height: 55.1, layerId: 1, shape: "RECT" }
    ]
  },
  HDR2: {
    name: "HDR2",
    pads: [
      { number: "1", x: 0, y: 0, width: 60, height: 60, layerId: 11, holeDiameter: 32, shape: "RECT" },
      { number: "2", x: 100, y: 0, width: 60, height: 60, layerId: 11, holeDiameter: 32, shape: "ELLIPSE" }
    ]
  },
  HDR3: {
    name: "HDR3",
    pads: [
      { number: "1", x: 0, y: 0, width: 60, height: 60, layerId: 11, holeDiameter: 32, shape: "RECT" },
      { number: "2", x: 100, y: 0, width: 60, height: 60, layerId: 11, holeDiameter: 32, shape: "ELLIPSE" },
      { number: "3", x: 200, y: 0, width: 60, height: 60, layerId: 11, holeDiameter: 32, shape: "ELLIPSE" }
    ]
  },
  HDR4: {
    name: "HDR4",
    pads: [
      { number: "1", x: 0, y: 0, width: 60, height: 60, layerId: 11, holeDiameter: 32, shape: "RECT" },
      { number: "2", x: 100, y: 0, width: 60, height: 60, layerId: 11, holeDiameter: 32, shape: "ELLIPSE" },
      { number: "3", x: 200, y: 0, width: 60, height: 60, layerId: 11, holeDiameter: 32, shape: "ELLIPSE" },
      { number: "4", x: 300, y: 0, width: 60, height: 60, layerId: 11, holeDiameter: 32, shape: "ELLIPSE" }
    ]
  },
  "TP0.5": {
    name: "TP0.5",
    pads: [
      { number: "1", x: 0, y: 0, width: 19.685, height: 19.685, layerId: 1, shape: "ELLIPSE" }
    ]
  }
};

export function resolveSymbolPins(
  symbolName: string,
  customPins?: readonly DesignPinSpec[]
): readonly DesignPinSpec[] {
  if (customPins && customPins.length > 0) {
    return customPins;
  }
  const preset = SYMBOL_PRESETS[symbolName.trim().toUpperCase()] ?? SYMBOL_PRESETS[symbolName.trim()];
  if (!preset) {
    throw new Error(
      `未知符号预设 '${symbolName}'：请使用内置预设（${Object.keys(SYMBOL_PRESETS).join(", ")}）或通过 customPins 提供真实符号引脚表`
    );
  }
  return preset.pins;
}

export function resolveFootprintPads(
  footprintName: string,
  customPads?: readonly DesignPadSpec[]
): readonly DesignPadSpec[] {
  if (customPads && customPads.length > 0) {
    return customPads;
  }
  const trimmed = footprintName.trim();
  const upper = trimmed.toUpperCase();
  const compact = upper.replace(/[-_\s]+/g, "");
  const underscore = upper.replace(/[-\s]+/g, "_");
  const preset =
    FOOTPRINT_PRESETS[upper] ??
    FOOTPRINT_PRESETS[trimmed] ??
    FOOTPRINT_PRESETS[underscore] ??
    FOOTPRINT_PRESETS[compact];
  if (!preset) {
    throw new Error(
      `未知封装预设 '${footprintName}'：请使用内置预设（${Object.keys(FOOTPRINT_PRESETS).join(", ")}）或通过 customPads / lcsc（配合 eda_lib_resolve 缓存自动注入）提供真实封装焊盘表`
    );
  }
  return preset.pads;
}

export function listBuiltinSymbolPresets(): readonly string[] {
  return Object.keys(SYMBOL_PRESETS);
}

export function listBuiltinFootprintPresets(): readonly string[] {
  return Object.keys(FOOTPRINT_PRESETS);
}
