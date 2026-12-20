self.onmessage = (e: MessageEvent<number>) => postMessage(e.data * 2);
