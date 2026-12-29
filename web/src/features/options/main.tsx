import { createRoot } from 'react-dom/client'
import { App } from './App'

import { Desk } from './Desk'
const snapshot = document.getElementById('offline')
createRoot(document.getElementById('root')!).render(
  snapshot ? (
    <Desk
      data={JSON.parse(snapshot.textContent!)}
      monitor={() => <p className="summary">离线快照 · Alpaca 指示报价 · 不自动刷新</p>}
    />
  ) : (
    <App />
  ),
)
