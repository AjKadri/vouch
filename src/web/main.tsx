import { createRoot } from 'react-dom/client';
import './styles.css';
import { Create } from './Create';
import { Customer } from './Customer';
import { Tech } from './Tech';

function App() {
  const [, kind, key] = location.pathname.split('/');
  if (kind === 't' && key) return <Tech token={key} />;
  if (kind === 'c' && key) return <Customer id={key} />;
  return <Create />;
}
createRoot(document.getElementById('root')!).render(<App />);
