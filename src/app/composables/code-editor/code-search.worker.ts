import { searchBatch, type SearchRequest } from './code-search';

self.onmessage = ({ data }: MessageEvent<SearchRequest>) => {
  try {
    self.postMessage({ result: searchBatch(data) });
  } catch (error) {
    self.postMessage({ error: String(error) });
  }
};
