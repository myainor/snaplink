// Mount snaplink inside an existing Express app instead of running a second process.
//   node examples/express.js
import express from 'express';
import { createShortener, createHandler, FileStore } from 'snaplink';

const shortener = createShortener({
  baseUrl: 'http://localhost:3000/s',
  store: new FileStore({ dir: './data' }),
  allowedHosts: ['localhost'],
  allowPrivateTargets: true,
});
await shortener.open();

const app = express();
app.use('/s', createHandler({ shortener, apiKey: process.env.SNAPLINK_API_KEY, basePath: '/s' }));
app.listen(3000);

// Or skip HTTP and create links from your own code:
//   const { shortUrl } = await shortener.create({ url: 'http://localhost/some/very/long/path' });
