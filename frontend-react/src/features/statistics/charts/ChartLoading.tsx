export function LoadingChart({height = 286}: {height?: number}) {
  return (
    <figure className="chart-block" aria-hidden="true">
      <div className="chart-placeholder chart-engine-loading skeleton-panel" style={{height}} aria-hidden="true">
        <div className="skeleton-copy"><span className="skeleton-line short" /><span className="skeleton-line" /><span className="skeleton-line medium" /></div>
      </div>
      <figcaption className="chart-caption"><span>&nbsp;</span><span>&nbsp;</span></figcaption>
    </figure>
  );
}

export function LoadingDonut() {
  return (
    <div className="stats-chart-card chart-engine-loading" aria-hidden="true">
      <span className="stats-kind skeleton-line" />
      <div className="category-donut"><div className="donut-empty-ring" /></div>
    </div>
  );
}
