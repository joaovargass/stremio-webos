/**
 * CSS token profile for webOS UI styles.
 * Install stylelint and stylelint-declaration-strict-value before running.
 */
import declarationStrictValue from 'stylelint-declaration-strict-value';

export default {
  plugins: [declarationStrictValue],
  rules: {
    'scale-unlimited/declaration-strict-value': [
      [
        '/color$/',
        'background',
        'background-image',
        'border',
        '/^(margin|padding|border|inset)(-|$)/',
        'box-shadow',
        'text-shadow',
        'font',
        'font-family',
        'font-size',
        'font-weight',
        'letter-spacing',
        'line-height',
        'outline',
        'height',
        'min-height',
        'max-height',
        'width',
        'min-width',
        'max-width',
        'max-inline-size',
        'gap',
        'row-gap',
        'column-gap',
        'border-radius',
        'transition',
        'animation-duration',
        'transition-duration',
        '/^(top|right|bottom|left)$/',
        'transform',
        'opacity',
        'z-index',
        'fill',
        'stroke',
      ],
      {
        ignoreVariables: true,
        ignoreFunctions: ['var', 'calc'],
        ignoreValues: ['inherit', 'initial', 'unset', 'revert', 'currentColor', 'none', 'normal', 'auto', 'transparent', '0'],
      },
    ],
  },
};