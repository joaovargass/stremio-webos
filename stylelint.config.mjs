/**
 * CSS token profile for webOS UI styles.
 * Requires stylelint and stylelint-declaration-strict-value (npm install both first).
 * Invoke on project sources only, not vendor trees (app CSS and service/webos-ui.css).
 */
import declarationStrictValue from 'stylelint-declaration-strict-value';

export default {
  ignoreFiles: ['node_modules/**', 'service/www/**', 'service/bin/**'],
  plugins: [declarationStrictValue],
  rules: {
    'scale-unlimited/declaration-strict-value': [
      [
        '/color$/',
        'background',
        'background-image',
        '/^(margin|padding)(-|$)/',
        '/^border(-(top|right|bottom|left))?-width$/',
        'box-shadow',
        'text-shadow',
        'font-family',
        'font-size',
        'font-weight',
        'letter-spacing',
        'line-height',
        'outline',
        'gap',
        'row-gap',
        'column-gap',
        'border-radius',
        'animation-duration',
        'transition-duration',
        'fill',
        'stroke',
      ],
      {
        ignoreVariables: true,
        ignoreFunctions: true,
        expandShorthand: true,
        ignoreValues: [
          'inherit',
          'initial',
          'unset',
          'revert',
          'currentColor',
          'none',
          'normal',
          'auto',
          'transparent',
          '0',
          '/^calc\\(/',
          'solid',
          'dashed',
          'dotted',
          'double',
          'hidden',
          '/^linear-gradient\\(/',
          '50%',
        ],
      },
    ],
  },
};