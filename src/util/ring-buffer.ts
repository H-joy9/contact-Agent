export class RingBuffer<T> {
  private items: T[] = [];

  constructor(private readonly capacity = 50) {}

  push(item: T): void {
    this.items.push(item);
    if (this.items.length > this.capacity) {
      this.items.splice(0, this.items.length - this.capacity);
    }
  }

  values(): T[] {
    return [...this.items];
  }

  get last(): T | undefined {
    return this.items[this.items.length - 1];
  }
}
