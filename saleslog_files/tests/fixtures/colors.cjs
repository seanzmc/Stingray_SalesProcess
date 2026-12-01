const ColorType = {RGB: 'RGB', THEME: 'THEME'};

function rgb(hex) {
  return {getColorType: () => ColorType.RGB, asRgbColor: () => ({asHexString: () => hex})};
}

function themeColor(slot) {
  return {getColorType: () => ColorType.THEME, asThemeColor: () => ({getThemeColorType: () => slot})};
}

module.exports = {ColorType, rgb, themeColor};
