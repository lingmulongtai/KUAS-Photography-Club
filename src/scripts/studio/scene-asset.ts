/** Share a pending scene choice and allow the same choice to retry after a load failure. */
export class SceneAsset<Id> {
  private load: (id: Id) => Promise<void>;
  private request: { id: Id; ready: Promise<void>; failed: boolean };

  constructor(load: (id: Id) => Promise<void>, initial: Id) {
    this.load = load;
    this.request = this.start(initial);
  }

  get ready() {
    return this.request.ready;
  }

  select(id: Id) {
    if (id !== this.request.id || this.request.failed) this.request = this.start(id);
    return this.ready;
  }

  private start(id: Id) {
    const request = { id, ready: this.load(id), failed: false };
    request.ready.catch(() => { request.failed = true; });
    return request;
  }
}
