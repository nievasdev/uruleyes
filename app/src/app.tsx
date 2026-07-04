import { LocationProvider, Router, Route } from 'preact-iso';
import { Buscador } from './pages/Buscador';
import { Norma } from './pages/Norma';
import { Raw } from './pages/Raw';
import { RawTextos } from './pages/RawTextos';
import { RawTexto } from './pages/RawTexto';

export function App() {
  return (
    <LocationProvider>
      <Router>
        <Route path="/" component={Buscador} />
        <Route path="/norma/:id" component={Norma} />
        <Route path="/raw" component={Raw} />
        <Route path="/raw/textos" component={RawTextos} />
        <Route path="/raw/textos/:fuenteId" component={RawTexto} />
      </Router>
    </LocationProvider>
  );
}
