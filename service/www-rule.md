# TV web app folder rule

## Focus rule

- Keep keyboard and remote focus on the control the viewer is using. Use the existing browser focus APIs and the app's existing navigation behavior; do not add a second focus manager.
- Preserve visible focus states. The app shell uses `button:focus` styling in `app/index.html`; the service UI defines its focus ring in `service/webos-ui.css`.
- When moving focus programmatically, use the established element focus behavior, as in `app/index.html` and `service/webos-logview.js`.

## Design token rule

- Define UI values as CSS custom properties in `service/webos-ui.css` and consume them with `var(...)` in component styles.
- Do not introduce literal values for properties covered by `stylelint.config.mjs`: colors, backgrounds, borders, shadows, typography, spacing, dimensions, gaps, outlines, radii, transitions, or animation durations.
- Keep the token profile aligned with the existing strict-value stylelint rule. Existing exceptions are limited to its configured values and functions.
