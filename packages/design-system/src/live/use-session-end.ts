/**
 * The session's end, told to a component: also one that fell between its
 * first render, which may have taken an answer to show, and its effects, or
 * while its effects were off.
 */

import { useEffect, useEffectEvent, useRef, useState } from "react";
import { onSessionEnd, sessionEnds, type SessionEndListener } from "./resources.js";

/** Runs `listener` each time the session ends, from the component's first render on; it sees the last committed props and state. */
export function useSessionEnd(listener: SessionEndListener): void {
  const [atFirstRender] = useState(sessionEnds);
  const heard = useRef(atFirstRender);
  const tell = useEffectEvent(listener);
  useEffect(
    () =>
      onSessionEnd((readAgain) => {
        heard.current = sessionEnds();
        tell(readAgain);
      }, heard.current),
    [],
  );
}
