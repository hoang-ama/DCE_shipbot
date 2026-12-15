let mutationQueue: Promise<void> = Promise.resolve();

export function withTokenMutationLock<T>(action: () => Promise<T>): Promise<T> {
  const operation = mutationQueue.then(action, action);
  mutationQueue = operation.then(() => undefined, () => undefined);
  return operation;
}
