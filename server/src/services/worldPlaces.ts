/**
 * Countries by continent, each with a few large cities, for the Find
 * businesses panel. A random or AI-chosen search lands on a city, not a whole
 * country: a country-wide map query is too large for the free map servers to
 * answer, and a city is what a sales list is actually worked by.
 *
 * Countries in the Middle East and the Caucasus are listed under Asia, Mexico,
 * Central America and the Caribbean under North America.
 */

export const CONTINENTS = ["Africa", "Asia", "Europe", "North America", "South America", "Oceania"] as const;
export type Continent = (typeof CONTINENTS)[number];

export interface WorldCountry {
  name: string;
  cities: string[];
}

export const WORLD: Record<Continent, WorldCountry[]> = {
  Africa: [
    { name: "Algeria", cities: ["Algiers", "Oran", "Constantine"] },
    { name: "Angola", cities: ["Luanda", "Huambo"] },
    { name: "Benin", cities: ["Cotonou", "Porto-Novo"] },
    { name: "Botswana", cities: ["Gaborone", "Francistown"] },
    { name: "Burkina Faso", cities: ["Ouagadougou", "Bobo-Dioulasso"] },
    { name: "Cameroon", cities: ["Douala", "Yaoundé"] },
    { name: "Côte d'Ivoire", cities: ["Abidjan", "Yamoussoukro", "Bouaké"] },
    { name: "DR Congo", cities: ["Kinshasa", "Lubumbashi"] },
    { name: "Egypt", cities: ["Cairo", "Alexandria", "Giza"] },
    { name: "Ethiopia", cities: ["Addis Ababa", "Dire Dawa"] },
    { name: "Gabon", cities: ["Libreville"] },
    { name: "Gambia", cities: ["Banjul", "Serekunda"] },
    { name: "Ghana", cities: ["Accra", "Kumasi", "Tema", "Takoradi", "Cape Coast", "Tamale"] },
    { name: "Kenya", cities: ["Nairobi", "Mombasa", "Kisumu"] },
    { name: "Liberia", cities: ["Monrovia"] },
    { name: "Madagascar", cities: ["Antananarivo"] },
    { name: "Malawi", cities: ["Lilongwe", "Blantyre"] },
    { name: "Mali", cities: ["Bamako"] },
    { name: "Mauritius", cities: ["Port Louis"] },
    { name: "Morocco", cities: ["Casablanca", "Rabat", "Marrakesh", "Tangier"] },
    { name: "Mozambique", cities: ["Maputo", "Beira"] },
    { name: "Namibia", cities: ["Windhoek", "Walvis Bay"] },
    { name: "Niger", cities: ["Niamey"] },
    { name: "Nigeria", cities: ["Lagos", "Abuja", "Port Harcourt", "Ibadan", "Kano"] },
    { name: "Rwanda", cities: ["Kigali"] },
    { name: "Senegal", cities: ["Dakar", "Thiès"] },
    { name: "Sierra Leone", cities: ["Freetown"] },
    { name: "South Africa", cities: ["Johannesburg", "Cape Town", "Durban", "Pretoria"] },
    { name: "Tanzania", cities: ["Dar es Salaam", "Arusha", "Dodoma"] },
    { name: "Togo", cities: ["Lomé"] },
    { name: "Tunisia", cities: ["Tunis", "Sfax"] },
    { name: "Uganda", cities: ["Kampala", "Entebbe"] },
    { name: "Zambia", cities: ["Lusaka", "Ndola"] },
    { name: "Zimbabwe", cities: ["Harare", "Bulawayo"] },
  ],
  Asia: [
    { name: "Bahrain", cities: ["Manama"] },
    { name: "Bangladesh", cities: ["Dhaka", "Chittagong"] },
    { name: "Cambodia", cities: ["Phnom Penh", "Siem Reap"] },
    { name: "China", cities: ["Shanghai", "Shenzhen", "Guangzhou", "Beijing"] },
    { name: "Georgia", cities: ["Tbilisi", "Batumi"] },
    { name: "Hong Kong", cities: ["Hong Kong"] },
    { name: "India", cities: ["Mumbai", "Bengaluru", "Delhi", "Hyderabad", "Chennai", "Pune"] },
    { name: "Indonesia", cities: ["Jakarta", "Surabaya", "Bandung", "Denpasar"] },
    { name: "Israel", cities: ["Tel Aviv", "Jerusalem", "Haifa"] },
    { name: "Japan", cities: ["Tokyo", "Osaka", "Yokohama", "Fukuoka"] },
    { name: "Jordan", cities: ["Amman"] },
    { name: "Kazakhstan", cities: ["Almaty", "Astana"] },
    { name: "Kuwait", cities: ["Kuwait City"] },
    { name: "Lebanon", cities: ["Beirut"] },
    { name: "Malaysia", cities: ["Kuala Lumpur", "Penang", "Johor Bahru"] },
    { name: "Nepal", cities: ["Kathmandu", "Pokhara"] },
    { name: "Oman", cities: ["Muscat"] },
    { name: "Pakistan", cities: ["Karachi", "Lahore", "Islamabad"] },
    { name: "Philippines", cities: ["Manila", "Cebu City", "Davao City"] },
    { name: "Qatar", cities: ["Doha"] },
    { name: "Saudi Arabia", cities: ["Riyadh", "Jeddah", "Dammam"] },
    { name: "Singapore", cities: ["Singapore"] },
    { name: "South Korea", cities: ["Seoul", "Busan", "Incheon"] },
    { name: "Sri Lanka", cities: ["Colombo", "Kandy"] },
    { name: "Taiwan", cities: ["Taipei", "Kaohsiung"] },
    { name: "Thailand", cities: ["Bangkok", "Chiang Mai", "Phuket"] },
    { name: "Turkey", cities: ["Istanbul", "Ankara", "Izmir", "Antalya"] },
    { name: "United Arab Emirates", cities: ["Dubai", "Abu Dhabi", "Sharjah"] },
    { name: "Uzbekistan", cities: ["Tashkent", "Samarkand"] },
    { name: "Vietnam", cities: ["Ho Chi Minh City", "Hanoi", "Da Nang"] },
  ],
  Europe: [
    { name: "Albania", cities: ["Tirana"] },
    { name: "Austria", cities: ["Vienna", "Graz", "Salzburg"] },
    { name: "Belgium", cities: ["Brussels", "Antwerp", "Ghent"] },
    { name: "Bosnia and Herzegovina", cities: ["Sarajevo"] },
    { name: "Bulgaria", cities: ["Sofia", "Plovdiv", "Varna"] },
    { name: "Croatia", cities: ["Zagreb", "Split"] },
    { name: "Cyprus", cities: ["Nicosia", "Limassol"] },
    { name: "Czechia", cities: ["Prague", "Brno"] },
    { name: "Denmark", cities: ["Copenhagen", "Aarhus"] },
    { name: "Estonia", cities: ["Tallinn"] },
    { name: "Finland", cities: ["Helsinki", "Tampere"] },
    { name: "France", cities: ["Paris", "Lyon", "Marseille", "Toulouse", "Bordeaux"] },
    { name: "Germany", cities: ["Berlin", "Munich", "Hamburg", "Frankfurt", "Cologne"] },
    { name: "Greece", cities: ["Athens", "Thessaloniki"] },
    { name: "Hungary", cities: ["Budapest", "Debrecen"] },
    { name: "Iceland", cities: ["Reykjavík"] },
    { name: "Ireland", cities: ["Dublin", "Cork", "Galway"] },
    { name: "Italy", cities: ["Rome", "Milan", "Naples", "Turin", "Florence"] },
    { name: "Latvia", cities: ["Riga"] },
    { name: "Lithuania", cities: ["Vilnius", "Kaunas"] },
    { name: "Luxembourg", cities: ["Luxembourg"] },
    { name: "Malta", cities: ["Valletta", "Sliema"] },
    { name: "Netherlands", cities: ["Amsterdam", "Rotterdam", "The Hague", "Utrecht"] },
    { name: "North Macedonia", cities: ["Skopje"] },
    { name: "Norway", cities: ["Oslo", "Bergen"] },
    { name: "Poland", cities: ["Warsaw", "Kraków", "Wrocław", "Gdańsk"] },
    { name: "Portugal", cities: ["Lisbon", "Porto", "Faro"] },
    { name: "Romania", cities: ["Bucharest", "Cluj-Napoca"] },
    { name: "Serbia", cities: ["Belgrade", "Novi Sad"] },
    { name: "Slovakia", cities: ["Bratislava"] },
    { name: "Slovenia", cities: ["Ljubljana"] },
    { name: "Spain", cities: ["Madrid", "Barcelona", "Valencia", "Seville", "Málaga"] },
    { name: "Sweden", cities: ["Stockholm", "Gothenburg", "Malmö"] },
    { name: "Switzerland", cities: ["Zurich", "Geneva", "Basel"] },
    { name: "Ukraine", cities: ["Kyiv", "Lviv", "Odesa"] },
    { name: "United Kingdom", cities: ["London", "Manchester", "Birmingham", "Leeds", "Glasgow", "Bristol"] },
  ],
  "North America": [
    { name: "Bahamas", cities: ["Nassau"] },
    { name: "Barbados", cities: ["Bridgetown"] },
    { name: "Canada", cities: ["Toronto", "Vancouver", "Montreal", "Calgary", "Ottawa"] },
    { name: "Costa Rica", cities: ["San José"] },
    { name: "Dominican Republic", cities: ["Santo Domingo", "Santiago de los Caballeros"] },
    { name: "Guatemala", cities: ["Guatemala City"] },
    { name: "Honduras", cities: ["Tegucigalpa", "San Pedro Sula"] },
    { name: "Jamaica", cities: ["Kingston", "Montego Bay"] },
    { name: "Mexico", cities: ["Mexico City", "Guadalajara", "Monterrey", "Cancún"] },
    { name: "Panama", cities: ["Panama City"] },
    { name: "Puerto Rico", cities: ["San Juan"] },
    { name: "Trinidad and Tobago", cities: ["Port of Spain"] },
    {
      name: "United States",
      cities: ["New York", "Los Angeles", "Chicago", "Houston", "Miami", "Atlanta", "Dallas", "Seattle", "Phoenix", "Denver"],
    },
  ],
  "South America": [
    { name: "Argentina", cities: ["Buenos Aires", "Córdoba", "Rosario"] },
    { name: "Bolivia", cities: ["La Paz", "Santa Cruz de la Sierra"] },
    { name: "Brazil", cities: ["São Paulo", "Rio de Janeiro", "Belo Horizonte", "Curitiba", "Brasília"] },
    { name: "Chile", cities: ["Santiago", "Valparaíso"] },
    { name: "Colombia", cities: ["Bogotá", "Medellín", "Cali"] },
    { name: "Ecuador", cities: ["Quito", "Guayaquil"] },
    { name: "Paraguay", cities: ["Asunción"] },
    { name: "Peru", cities: ["Lima", "Arequipa", "Cusco"] },
    { name: "Uruguay", cities: ["Montevideo"] },
    { name: "Venezuela", cities: ["Caracas"] },
  ],
  Oceania: [
    { name: "Australia", cities: ["Sydney", "Melbourne", "Brisbane", "Perth", "Adelaide"] },
    { name: "Fiji", cities: ["Suva", "Nadi"] },
    { name: "New Zealand", cities: ["Auckland", "Wellington", "Christchurch"] },
    { name: "Papua New Guinea", cities: ["Port Moresby"] },
  ],
};

export function isContinent(value: unknown): value is Continent {
  return typeof value === "string" && (CONTINENTS as readonly string[]).includes(value);
}

/** The country by name, case-insensitive, with its continent. */
export function findCountry(name: string): { continent: Continent; country: WorldCountry } | null {
  const wanted = name.trim().toLowerCase();
  for (const continent of CONTINENTS) {
    const country = WORLD[continent].find((c) => c.name.toLowerCase() === wanted);
    if (country) return { continent, country };
  }
  return null;
}

/** Every "City, Country" the scope allows: one country, one continent, or the world. */
export function placesIn(scope: { continent?: Continent | null; country?: string | null }): string[] {
  if (scope.country) {
    const found = findCountry(scope.country);
    if (found) return found.country.cities.map((city) => `${city}, ${found.country.name}`);
    // A country not on the list is still a real answer: search the name itself.
    return [scope.country.trim()];
  }
  const continents = scope.continent ? [scope.continent] : [...CONTINENTS];
  return continents.flatMap((c) => WORLD[c].flatMap((country) => country.cities.map((city) => `${city}, ${country.name}`)));
}
