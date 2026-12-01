declare module 'react' {
  export type ReactNode =
    | ReactElement
    | string
    | number
    | boolean
    | null
    | undefined
    | Iterable<ReactNode>;

  export interface ReactElement<P = unknown> {
    type: unknown;
    props: P;
    key: string | null;
  }

  export interface RefObject<T> {
    current: T;
  }

  export interface ChangeEvent<T = Element> {
    target: T;
    currentTarget: T;
  }

  export type SetStateAction<S> = S | ((prevState: S) => S);
  export type Dispatch<A> = (value: A) => void;

  export function useState<S>(
    initialState: S | (() => S),
  ): [S, Dispatch<SetStateAction<S>>];

  export function useRef<T>(initialValue: T): RefObject<T>;

  export function useCallback<T extends (...args: never[]) => unknown>(
    callback: T,
    deps: readonly unknown[],
  ): T;

  export function useLayoutEffect(
    effect: () => void | (() => void),
    deps?: readonly unknown[],
  ): void;

  export namespace JSX {
    type Element = ReactElement;
    interface IntrinsicElements {
      [elemName: string]: Record<string, unknown>;
    }
  }

  const React: {
    Fragment: unknown;
  };
  export default React;
}

declare module 'react/jsx-runtime' {
  import type { ReactElement } from 'react';

  export namespace JSX {
    type Element = ReactElement;
    interface IntrinsicElements {
      [elemName: string]: Record<string, unknown>;
    }
  }

  export const Fragment: unknown;
  export function jsx(
    type: unknown,
    props: Record<string, unknown>,
    key?: string,
  ): ReactElement;
  export function jsxs(
    type: unknown,
    props: Record<string, unknown>,
    key?: string,
  ): ReactElement;
}

declare module 'react-dom/client' {
  import type { ReactNode } from 'react';

  export interface Root {
    render(children: ReactNode): void;
    unmount(): void;
  }

  export function createRoot(container: Element | DocumentFragment): Root;
}
