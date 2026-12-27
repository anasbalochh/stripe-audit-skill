const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
export async function again<T>(work: () => Promise<T>, times = 3): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await work()
    } catch (error) {
      if (attempt >= times) throw error
      await pause(250 * 2 ** attempt)
    }
  }
}
