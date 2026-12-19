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
        'border',
        'box-shadow',
        'font-family',
        'font-size',
        'font-weight',
        'letter-spacing',
        'line-height',
        'margin',
        'outline',
        'padding',
        'height',
        'min-height',
        'max-height',
        'width',
        'min-width',
        'max-width',
        'gap',
        'row-gap',
        'column-gap',
        'border-radius',
        'transition',
        'animation-duration',
        'transition-duration',
      ],
      {
        ignoreVariables: true,
        ignoreFunctions: true,
        ignoreValues: ['inherit', 'initial', 'unset', 'revert', 'currentColor', 'none', 'normal', 'auto', 'transparent', '0'],
      },
    ],
  },
};
