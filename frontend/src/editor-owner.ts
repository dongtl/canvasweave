/** A replaced provider may finish disposing after its successor has mounted. */
export function createEditorOwner<T>() {
  let subscription: { dispose(): void } | undefined;
  return {
    current: null as T | null,
    activate(editor: T, nextSubscription: { dispose(): void }) {
      const previous = subscription;
      this.current = editor;
      subscription = nextSubscription;
      previous?.dispose();
    },
    dispose(editor: T) {
      if (this.current !== editor) return;
      this.current = null;
      const currentSubscription = subscription;
      subscription = undefined;
      currentSubscription?.dispose();
    },
  };
}
