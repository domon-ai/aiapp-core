declare module '@deepseek-ai/dsh-client-store' {
  export interface ObservableSnapshot<T> {
    getSnapshot(): T
    subscribe(fn: () => void): () => void
  }
}
