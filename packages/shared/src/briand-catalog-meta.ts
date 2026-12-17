/**
 * Briand-owned UI categories, dedicated-workflow notes, sensitivity policies, and
 * search vocabulary for the built-in Enbox module directory.
 *
 * Enbox (`@enbox/modules`) ships pure DWN definitions and JSON Schemas only; any
 * dapp-specific presentation, search synonyms, or UX workflow metadata lives here.
 */

export const BRIAND_MODULE_CATEGORIES: Readonly<Record<string, string>> = {
  'https://enbox.id/modules/belongings/v1': 'Home',
  'https://enbox.id/modules/bills/v1': 'Money',
  'https://enbox.id/modules/bookmarks/v1': 'Notes and media',
  'https://enbox.id/modules/budgets/v1': 'Money',
  'https://enbox.id/modules/cards-passes/v1': 'Travel',
  'https://enbox.id/modules/career-history/v1': 'Work and learning',
  'https://enbox.id/modules/collaboration/v1': 'Platform',
  'https://identity.foundation/modules/connect': 'Platform',
  'https://enbox.id/modules/contacts/v1': 'People and identity',
  'https://enbox.id/modules/conversations/v1': 'Platform',
  'https://enbox.id/modules/credentials/v1': 'Platform',
  'https://enbox.id/modules/cycle-tracking/v1': 'Health',
  'https://enbox.id/modules/debts-loans/v1': 'Money',
  'https://enbox.id/modules/devices/v1': 'Home',
  'https://enbox.id/modules/documents/v1': 'People and identity',
  'https://enbox.id/modules/events/v1': 'Plans and tasks',
  'https://enbox.id/modules/expenses/v1': 'Money',
  'https://enbox.id/modules/files/v1': 'Platform',
  'https://enbox.id/modules/financial-accounts/v1': 'Money',
  'https://enbox.id/modules/food-diary/v1': 'Food and shopping',
  'https://enbox.id/modules/goals/v1': 'Plans and tasks',
  'https://enbox.id/modules/groceries/v1': 'Food and shopping',
  'https://enbox.id/modules/habits/v1': 'Plans and tasks',
  'https://enbox.id/modules/health-profile/v1': 'Health',
  'https://enbox.id/modules/housing/v1': 'Home',
  'https://enbox.id/modules/identity-documents/v1': 'People and identity',
  'https://enbox.id/modules/income/v1': 'Money',
  'https://enbox.id/modules/insurance/v1': 'Money',
  'https://enbox.id/modules/investment-holdings/v1': 'Money',
  'https://enbox.id/modules/journal/v1': 'Notes and media',
  'https://enbox.id/modules/maintenance/v1': 'Home',
  'https://enbox.id/modules/meal-plans/v1': 'Food and shopping',
  'https://enbox.id/modules/measurements/v1': 'Health',
  'https://enbox.id/modules/media-library/v1': 'Notes and media',
  'https://enbox.id/modules/medical-records/v1': 'Health',
  'https://enbox.id/modules/medications/v1': 'Health',
  'https://enbox.id/modules/mood/v1': 'Health',
  'https://enbox.id/modules/notebook/v1': 'Notes and media',
  'https://enbox.id/modules/notebook-realtime/v1': 'Platform',
  'https://enbox.id/modules/online-accounts/v1': 'People and identity',
  'https://enbox.id/modules/pantry/v1': 'Food and shopping',
  'https://enbox.id/modules/personal-projects/v1': 'Plans and tasks',
  'https://enbox.id/modules/pet-care/v1': 'Home',
  'https://enbox.id/modules/places/v1': 'Travel',
  'https://identity.foundation/modules/preferences': 'People and identity',
  'https://identity.foundation/modules/profile': 'People and identity',
  'https://enbox.id/modules/purchases/v1': 'Food and shopping',
  'https://enbox.id/modules/receipts/v1': 'Money',
  'https://enbox.id/modules/recipes/v1': 'Food and shopping',
  'https://enbox.id/modules/relationships/v1': 'Platform',
  'https://enbox.id/modules/reservations/v1': 'Travel',
  'https://enbox.id/modules/shared-expenses/v1': 'Money',
  'https://enbox.id/modules/shopping-wishlists/v1': 'Food and shopping',
  'https://enbox.id/modules/sleep/v1': 'Health',
  'https://enbox.id/modules/stock-watchlists/v1': 'Money',
  'https://enbox.id/modules/subscriptions/v1': 'Money',
  'https://enbox.id/modules/symptoms/v1': 'Health',
  'https://enbox.id/modules/tasks/v1': 'Plans and tasks',
  'https://enbox.id/modules/transactions/v1': 'Money',
  'https://enbox.id/modules/trips/v1': 'Travel',
  'https://enbox.id/modules/vehicles/v1': 'Home',
  'https://enbox.id/modules/warranties/v1': 'Home',
  'https://enbox.id/modules/workouts/v1': 'Health',
};

/**
 * Modules handled by dedicated UX/protocol flows rather than generic JSON record capture.
 * Platform modules are always non-generic; personal modules listed here have dedicated
 * flows (e.g., public profile editor, wallet preferences, CRDT notebook until adapter ships).
 */
export const BRIAND_MODULE_WORKFLOWS: Readonly<Record<string, string>> = {
  'https://enbox.id/modules/collaboration/v1':
    'Open managed sharing for the selected space. Confirm the recipient and role through the owner’s membership or invitation workflow.',
  'https://identity.foundation/modules/connect':
    'Use wallet setup and discovery. A connection request confers no generic profile or record-writing authority.',
  'https://enbox.id/modules/conversations/v1':
    'Open the conversation archive for an explicitly selected thread or import. Briand maintains its own chat history, and personal facts in a chat go to their respective domains.',
  'https://enbox.id/modules/credentials/v1':
    'Open the credential wallet to receive native issuer-secured bytes, verify a credential, or approve a specific presentation. An ID scan goes to Identity Documents.',
  'https://enbox.id/modules/files/v1':
    'Use the file upload or revision workflow with actual bytes. Link an existing file from its receipt, credential evidence or document record when appropriate.',
  'https://enbox.id/modules/notebook/v1':
    'Use notebook_read and notebook_write (CRDT yjs1) to read, create, and edit Notebook pages compatible with notesd.',
  'https://enbox.id/modules/notebook-realtime/v1':
    'Open live editing for an existing Notebook page. Reuse its membership and generate session keys through the realtime client.',
  'https://identity.foundation/modules/preferences':
    'Manage wallet preferences in your wallet.',
  'https://identity.foundation/modules/profile':
    'Open profile editing and confirm what will be public. An address-book entry for another person belongs in Contacts.',
  'https://enbox.id/modules/relationships/v1':
    'Use the selected relationship action after the user chooses the peer and direction. Contact details belong in Contacts. DWN membership and grants are managed separately.',
};

/**
 * Briand-owned search vocabulary and conversational synonyms for built-in modules.
 * Never alters wallet definitions or schema fingerprints.
 */
export const BRIAND_MODULE_KEYWORDS: Readonly<Record<string, readonly string[]>> = {
  belongings: ['serial number', 'my appliance', 'asset inventory', 'my laptop', 'macbook', 'laptop', 'appliance'],
  bills: ['bill due', 'electricity bill', 'invoice due', 'payee', 'rent', 'monthly bill', 'recurring payment', 'utility bill'],
  bookmarks: ['bookmark', 'save this link', 'read later', 'save this url'],
  budgets: ['budget', 'spending limit', 'allocate', 'expenses', 'monthly spending', 'spending plan'],
  'cards-passes': ['library card', 'loyalty pass', 'transit pass', 'admission', 'ticket', 'barcode', 'loyalty', 'frequent flyer', 'boarding pass'],
  'career-history': ['resume', 'résumé', 'worked at', 'studied at', 'employment history'],
  collaboration: ['share space', 'invite', 'member'],
  connect: ['wallet discovery', 'connect wallet'],
  contacts: ['address book', 'contact details', 'phone number', 'email address'],
  conversations: ['archive conversation', 'import thread', 'message history'],
  credentials: ['verifiable credential', 'credential presentation', 'signed credential'],
  'cycle-tracking': ['cycle dates', 'period started', 'cycle tracking'],
  'debts-loans': ['loan agreement', 'borrowed', 'lent money', 'repayment'],
  devices: ['operating system', 'device setup', 'configuration snapshot'],
  documents: ['contract', 'agreement', 'certificate', 'diploma', 'legal document', 'addendum', 'property deed', 'estate document'],
  events: ['appointment', 'calendar', 'scheduled', 'meeting', 'all-day'],
  expenses: ['spent', 'expense', 'expenses', 'paid for', 'cost me', 'spending', 'spend', 'paid'],
  files: ['save file', 'upload', 'file revision'],
  'financial-accounts': ['brokerage account', 'bank account', 'investment account'],
  'food-diary': ['i ate', 'i had for lunch', 'food diary', 'i drank'],
  goals: ['my goal', 'target outcome', 'goal progress', 'learn', 'learning', 'study'],
  groceries: ['grocery list', 'shopping list', 'pick up milk', 'supermarket'],
  habits: ['habit', 'streak', 'check in', 'daily practice'],
  'health-profile': ['allergic', 'allergy', 'diagnosed', 'health condition'],
  housing: ['lease term', 'moved in', 'rental agreement', 'tenancy', 'landlord', 'apartment', 'lease', 'mortgage'],
  'identity-documents': ['government id', 'identity card', 'national id', 'state id', 'passport', 'driving licence', 'driving license', 'driver’s licence', 'driver license', 'drivers license'],
  income: ['salary', 'paystub', 'paycheck', 'income', 'freelance invoice', 'tax return', 'tax filing', 'w-2', '1099', 'dividend income'],
  insurance: ['insurance policy', 'insurance claim', 'deductible'],
  'investment-holdings': ['i own shares', 'shares of', 'cost basis', 'executed trade', 'position'],
  journal: ['journal', 'diary', 'dear diary', 'reflection', 'today I'],
  maintenance: ['maintenance', 'oil change', 'replaced battery', 'repair history'],
  'meal-plans': ['meal plan', 'dinner plan', 'on the menu'],
  measurements: ['blood pressure', 'heart rate', 'weighed', 'measurement'],
  'media-library': ['reading list', 'isbn', 'book edition', 'movie', 'tv show', 'watch later', 'podcast', 'episode', 'album', 'music recording', 'video game', 'playback', 'book review', 'highlight'],
  'medical-records': ['visited the clinic', 'clinical visit', 'vaccinated', 'immunization', 'doctor', 'clinic', 'flu shot', 'vaccine', 'vaccination', 'hospital'],
  medications: ['my medication', 'prescription', 'took my dose', 'dispensed', 'medication', 'medicine', 'pill', 'tablet', 'dosage', 'mg'],
  mood: ['mood check-in', 'log my mood', 'how I felt', 'feeling', 'stressed', 'anxious', 'energy'],
  notebook: ['save a note', 'notebook', 'journal entry', 'page'],
  'notebook-realtime': ['collaborate live', 'notebook session'],
  'online-accounts': ['service account', 'username', 'account handle'],
  pantry: ['pantry', 'on hand', 'in my freezer', 'used one can'],
  'personal-projects': ['project brief', 'milestone', 'renovation project', 'project scope'],
  'pet-care': ['my dog', 'my cat', 'vet visit', 'pet care', 'vet', 'veterinarian', 'dog', 'cat', 'pet', 'rabies'],
  places: ['saved place', 'street address', 'coordinates', 'favorite cafe'],
  profile: ['publish profile', 'update public bio', 'public avatar'],
  purchases: ['order number', 'my order', 'shipped', 'return window', 'delivery tracking', 'bought', 'purchased', 'ordered', 'refund'],
  receipts: ['receipt', 'sales slip', 'subtotal', 'receipt number'],
  recipes: ['my recipe', 'ingredients', 'method', 'directions', 'cook time'],
  relationships: ['follow DID', 'block peer', 'connection request'],
  reservations: ['booking confirmation', 'hotel reservation', 'flight confirmation', 'reservation number'],
  'shared-expenses': ['split dinner', 'group expense', 'settle up', 'split the bill'],
  'shopping-wishlists': ['wishlist', 'wish list', 'want to buy', 'target price'],
  sleep: ['sleep log', 'fell asleep', 'woke up', 'slept from'],
  'stock-watchlists': ['watchlist', 'track these stocks', 'stock ticker', 'follow this stock'],
  subscriptions: ['subscription', 'renews', 'trial ends', 'billing cycle'],
  symptoms: ['symptom log', 'headache started', 'pain episode'],
  tasks: ['remind me', 'to-do', 'checklist', 'action item', 'deadline', 'reminder', 'todo'],
  transactions: ['posted debit', 'credited', 'bank statement', 'ledger transaction'],
  trips: ['itinerary', 'my trip', 'trip planning'],
  vehicles: ['vehicle registration', 'license plate', 'licence plate', 'odometer', 'vin', 'car', 'mileage'],
  warranties: ['manufacturer warranty', 'warranty claim', 'coverage period'],
  workouts: ['i ran', 'my workout', 'training routine', 'finished a run', 'workout', 'exercise', 'ran', 'running', 'jog', 'gym', 'cycling'],
};

/**
 * Catalog collections holding genuinely sensitive personal, medical, financial,
 * identity, credential, or private-residence records that always require explicit
 * review before saving.
 */
export const SENSITIVE_CATALOG_MODULE_IDS = new Set([
  'identity-documents',
  'documents',
  'online-accounts',
  'credentials',
  'contacts',
  'profile',
  'journal',
  'health-profile',
  'medical-records',
  'medications',
  'symptoms',
  'cycle-tracking',
  'measurements',
  'mood',
  'sleep',
  'financial-accounts',
  'transactions',
  'investment-holdings',
  'income',
  'insurance',
  'debts-loans',
  'bills',
  'cards-passes',
  'housing',
  'vehicles',
]);

/** Derived field-level sensitive hints layered onto DirectoryModule.capture without altering catalog bundles or fingerprints. */
export const EXTRA_SENSITIVE_FIELDS: Readonly<Record<string, readonly string[]>> = {
  reservations: ['confirmationCode', 'travellers'],
};
