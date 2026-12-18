import { createRoot } from 'react-dom/client';
import '@fontsource-variable/inter';
import './styles.css';
import { Create } from './Create';
import { Customer } from './Customer';
import { Tech } from './Tech';
import { Landing } from './Landing';
import { AppBar } from './views';

function App() {
  const [, kind, key] = location.pathname.split('/');
  if (kind === 't' && key) return <><AppBar /><Tech token={key} /></>;
  if (kind === 'c' && key) return <><AppBar /><Customer id={key} /></>;
  if (kind === 'app') return <><AppBar /><Create /></>;
  return <Landing />;
}
createRoot(document.getElementById('root')!).render(<App />);
