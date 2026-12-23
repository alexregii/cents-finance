import {useLayoutEffect, useRef} from "react";
import {captureAnchor} from "./scrollAnchor";
import type {Connection} from "../../shared/model/accounts";

export function useBankConnectionRemovalAnchor(connections: Connection[]) {
  const anchorRef = useRef<{connectionId: number; restore: () => void} | null>(null);
  useLayoutEffect(() => {
    const anchor = anchorRef.current;
    if (!anchor || connections.some((connection) => connection.id === anchor.connectionId)) return;
    window.requestAnimationFrame(() => {
      if (anchorRef.current !== anchor) return;
      anchor.restore();
      anchorRef.current = null;
    });
  }, [connections]);

  return (connectionId: number) => {
    const element = document.getElementById("bank-connections");
    const anchor = element ? {connectionId, restore: captureAnchor(element)} : null;
    anchorRef.current = anchor;
    return () => {
      if (anchorRef.current === anchor) anchorRef.current = null;
    };
  };
}
