import 'dotenv/config';
import express from 'express';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApiApp, parseSafeExternalHttpUrl } from './server/app.ts';

export { parseSafeExternalHttpUrl };

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3000;
const isProd = process.env.NODE_ENV === 'production';

async function startServer() {
  const app = createApiApp();

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.use((err: unknown, req: express.Request, res: express.Response, next: express.NextFunction) => {
    const anyErr = err as { type?: string; status?: number };
    if (anyErr?.type === 'entity.parse.failed' || anyErr?.status === 400) {
      res.status(400).json({ error: 'صيغة البيانات المرسلة غير صالحة.' });
      return;
    }
    if (anyErr?.type === 'entity.too.large' || anyErr?.status === 413) {
      res.status(413).json({ error: 'حجم الطلب يتجاوز الحد المسموح.' });
      return;
    }
    if (res.headersSent) {
      next(err);
      return;
    }
    if (req.path.startsWith('/api/')) {
      res.status(500).json({ error: 'حدث خطأ غير متوقع في الخادم.' });
      return;
    }
    res.status(500).send('Internal Server Error');
  });

  const httpServer = createServer(app);
  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`NYXO server running on http://0.0.0.0:${PORT}`);
  });
}

startServer();
