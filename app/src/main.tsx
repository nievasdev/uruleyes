import { render } from 'preact';
import './styles/tokens.css';
import './styles/global.css';
import './styles/buscador.css';
import './styles/norma.css';
import './styles/raw.css';
import { App } from './app';

render(<App />, document.getElementById('app')!);
