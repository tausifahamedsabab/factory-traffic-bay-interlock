import cors from 'cors';
import express, { type NextFunction, type Request, type Response } from 'express';
import helmet from 'helmet';
import { env } from './config/env.js';
import { healthRouter } from './routes/health.routes.js';

export const app = express();

app.disable('x-powered-by');
app.use(helmet());
app.use(
  cors({
    origin: env.CORS_ORIGIN,
  }),
);
app.use(express.json({ limit: '1mb' }));

app.get('/api', (_req, res) => {
  res.status(200).json({
    message: 'Factory Traffic & Bay Interlock API',
  });
});

app.use('/api', healthRouter);

app.use((_req, res) => {
  res.status(404).json({
    error: {
      message: 'Not Found',
    },
  });
});

app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  const isError = err instanceof Error;
  const message = isError ? err.message : 'Internal Server Error';
  const status =
    typeof err === 'object' &&
    err !== null &&
    'status' in err &&
    typeof (err as { status?: unknown }).status === 'number'
      ? (err as { status: number }).status
      : 500;

  if (env.NODE_ENV !== 'test') {
    console.error(err);
  }

  res.status(status).json({
    error: {
      message: status >= 500 ? 'Internal Server Error' : message,
    },
  });
});
