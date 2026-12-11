import { useContext, useEffect, useRef } from "react";
import { UNSAFE_DataRouterContext, useBlocker } from "react-router-dom";

type Props = { when: () => boolean; navigateSafely: (leave: () => void) => Promise<void> };
/** Data-router blocking covers Back, Forward and programmatic navigation before unmount. */
function NavigationBlocker({ when, navigateSafely }: Props) {
  const blocker = useBlocker(when);
  const navigate = useRef(navigateSafely);
  const handling = useRef(false);
  navigate.current = navigateSafely;
  useEffect(() => {
    if (blocker.state !== "blocked" || handling.current) return;
    handling.current = true;
    let proceeded = false;
    void navigate.current(() => { proceeded = true; blocker.proceed(); }).finally(() => {
      if (!proceeded) blocker.reset();
      handling.current = false;
    });
  }, [blocker]);
  return null;
}
export function EditorNavigationBlocker(props: Props) {
  const context = useContext(UNSAFE_DataRouterContext);
  // Component-only harnesses use MemoryRouter; production always uses the data router.
  return context ? <NavigationBlocker {...props} /> : null;
}
