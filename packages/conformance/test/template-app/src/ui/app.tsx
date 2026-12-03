/**
 * The adopter's frame module `templates/ui-render-cost.test.tsx` imports as
 * `../src/ui/app.js`, so the type checker holds the template against the
 * design system's real `renderCostProbe` and `AppHeader` under the browser
 * lib. Vitest collects no file here.
 */
import type { ReactNode } from "react";

import { Frame } from "./header.js";

export function App(): ReactNode {
  return <Frame path="/">{null}</Frame>;
}
