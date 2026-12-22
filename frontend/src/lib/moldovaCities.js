// All cities and towns in the Republic of Moldova (66), from Wikipedia.
// Florești is always first; the rest are sorted alphabetically.
const OTHER_CITIES = [
  'Anenii Noi', 'Basarabeasca', 'Bălți', 'Biruința', 'Borceag', 'Briceni',
  'Bucovăț', 'Cahul', 'Camenca', 'Cantemir', 'Căinari', 'Călărași', 'Căușeni',
  'Ceadîr-Lunga', 'Chișinău', 'Cimișlia', 'Codru', 'Comrat', 'Cornești',
  'Costești', 'Crasnoe', 'Cricova', 'Criuleni', 'Cupcini', 'Dnestrovsc',
  'Dondușeni', 'Drochia', 'Dubăsari', 'Durlești', 'Edineț', 'Fălești', 'Frunză',
  'Ghindești', 'Glodeni', 'Grigoriopol', 'Hîncești', 'Ialoveni', 'Iargara',
  'Leova', 'Lipcani', 'Maiac', 'Mărculești', 'Nisporeni', 'Ocnița', 'Orhei',
  'Otaci', 'Rezina', 'Rîbnița', 'Rîșcani', 'Sîngera', 'Sîngerei', 'Slobozia',
  'Soroca', 'Strășeni', 'Șoldănești', 'Ștefan Vodă', 'Taraclia', 'Telenești',
  'Tighina', 'Tiraspol', 'Tiraspolul Nou', 'Tvardița', 'Ungheni', 'Vadul lui Vodă',
  'Vatra', 'Vulcănești',
];

export const MOLDOVA_CITIES = ['Florești', ...OTHER_CITIES.sort((a, b) =>
  a.localeCompare(b, 'ro', { sensitivity: 'base' })
)];
EOF