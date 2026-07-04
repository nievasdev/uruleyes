import { useEffect, useState } from 'preact/hooks';

interface RespuestaPaginada<T> {
  data: T[];
  total: number;
  totalPages: number;
}

/**
 * Estado de una lista paginada que se consulta a la API del
 * scraper: maneja página actual, carga, error y filas.
 * Compartido por las vistas /raw y /raw/textos.
 */
export function usePaginado<T>(
  fetcher: (page: number, pageSize: number) => Promise<RespuestaPaginada<T>>,
  pageSize: number,
) {
  const [page, setPage] = useState(1);
  const [rows, setRows] = useState<T[]>([]);
  const [total, setTotal] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);

    fetcher(page, pageSize)
      .then(res => {
        if (cancelled) return;
        setRows(res.data);
        setTotal(res.total);
        setTotalPages(res.totalPages);
      })
      .catch(err => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => { cancelled = true; };
  }, [page, pageSize]);

  return { page, setPage, rows, total, totalPages, loading, error };
}
