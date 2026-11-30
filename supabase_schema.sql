-- DuneCamps Supabase Schema (Hardened RLS & Integrity Constraints)

-- Destinations Enum
CREATE TYPE destination_type AS ENUM ('merzouga', 'zagora', 'agafay', 'foumzguid', 'ouarzazate', 'mhamid');
CREATE TYPE verification_tier_type AS ENUM ('listed', 'verified', 'elite');
CREATE TYPE booking_status_type AS ENUM ('pending', 'awaiting_payment', 'confirmed', 'cancelled', 'completed', 'refunded');
CREATE TYPE language_type AS ENUM ('en', 'fr', 'ar');

-- Camps Table
CREATE TABLE camps (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  slug TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  description_en TEXT NOT NULL,
  description_fr TEXT NOT NULL,
  destination destination_type NOT NULL,
  latitude DECIMAL(10, 8) NOT NULL,
  longitude DECIMAL(11, 8) NOT NULL,
  price_per_night DECIMAL(10, 2) NOT NULL CHECK (price_per_night >= 0),
  currency TEXT DEFAULT 'EUR',
  verification_tier verification_tier_type DEFAULT 'listed',
  private_bathroom BOOLEAN DEFAULT true,
  max_guests INTEGER NOT NULL CHECK (max_guests > 0),
  featured_until TIMESTAMP WITH TIME ZONE,
  status TEXT DEFAULT 'active' CHECK (status IN ('active', 'under_review', 'suspended')),
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- Tent Types Table
CREATE TABLE tent_types (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  camp_id UUID NOT NULL REFERENCES camps(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT,
  capacity INTEGER NOT NULL CHECK (capacity > 0),
  price_modifier DECIMAL(10, 2) DEFAULT 0.00,
  images JSONB DEFAULT '[]'::JSONB
);

-- Availability Table
CREATE TABLE availability (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  camp_id UUID NOT NULL REFERENCES camps(id) ON DELETE CASCADE,
  date DATE NOT NULL,
  total_tents INTEGER NOT NULL CHECK (total_tents >= 0),
  booked_tents INTEGER DEFAULT 0 CHECK (booked_tents >= 0 AND booked_tents <= total_tents),
  UNIQUE(camp_id, date)
);

-- Users (Profiles) linked to Supabase Auth
CREATE TABLE profiles (
  id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  full_name TEXT,
  whatsapp TEXT,
  role TEXT DEFAULT 'traveler' CHECK (role IN ('traveler', 'operator', 'admin')),
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- Bookings Table
CREATE TABLE bookings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  booking_reference TEXT UNIQUE NOT NULL,
  camp_id UUID NOT NULL REFERENCES camps(id),
  tent_type_id UUID REFERENCES tent_types(id),
  user_id UUID REFERENCES auth.users(id),
  guest_name TEXT NOT NULL,
  guest_email TEXT NOT NULL,
  guest_whatsapp TEXT,
  check_in DATE NOT NULL,
  check_out DATE NOT NULL,
  guests INTEGER NOT NULL CHECK (guests > 0),
  total_price DECIMAL(10, 2) NOT NULL CHECK (total_price >= 0),
  status booking_status_type DEFAULT 'pending',
  stripe_payment_id TEXT,
  voucher_token TEXT UNIQUE DEFAULT encode(gen_random_bytes(12), 'hex'),
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  CHECK (check_out > check_in)
);

-- Reviews Table
CREATE TABLE reviews (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  camp_id UUID NOT NULL REFERENCES camps(id) ON DELETE CASCADE,
  booking_id UUID REFERENCES bookings(id),
  user_id UUID NOT NULL REFERENCES auth.users(id),
  rating INTEGER NOT NULL CHECK (rating >= 1 AND rating <= 5),
  body TEXT,
  language language_type NOT NULL,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- Operators Table (Owner-scoped private contact & payout details)
CREATE TABLE operators (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  camp_id UUID NOT NULL REFERENCES camps(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  whatsapp TEXT,
  response_rate DECIMAL(3, 2) CHECK (response_rate >= 0 AND response_rate <= 1),
  verified_at TIMESTAMP WITH TIME ZONE,
  commission_rate DECIMAL(3, 2) DEFAULT 0.17 CHECK (commission_rate >= 0 AND commission_rate <= 1),
  UNIQUE(user_id, camp_id)
);

-- Referral Links
CREATE TABLE referral_links (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  affiliate_code TEXT UNIQUE NOT NULL,
  owner_name TEXT,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- Enable Row Level Security on ALL tables
ALTER TABLE camps ENABLE ROW LEVEL SECURITY;
ALTER TABLE tent_types ENABLE ROW LEVEL SECURITY;
ALTER TABLE availability ENABLE ROW LEVEL SECURITY;
ALTER TABLE profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE bookings ENABLE ROW LEVEL SECURITY;
ALTER TABLE reviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE operators ENABLE ROW LEVEL SECURITY;
ALTER TABLE referral_links ENABLE ROW LEVEL SECURITY;

-- Public catalog read access (only active camps)
CREATE POLICY "Public active camps access" ON camps
  FOR SELECT USING (status = 'active');

CREATE POLICY "Public tent_types access" ON tent_types
  FOR SELECT USING (
    EXISTS (SELECT 1 FROM camps WHERE camps.id = tent_types.camp_id AND camps.status = 'active')
  );

CREATE POLICY "Public availability access" ON availability
  FOR SELECT USING (
    EXISTS (SELECT 1 FROM camps WHERE camps.id = availability.camp_id AND camps.status = 'active')
  );

CREATE POLICY "Public reviews access" ON reviews
  FOR SELECT USING (true);

-- Profile ownership policies
CREATE POLICY "Users can view own profile" ON profiles
  FOR SELECT USING (auth.uid() = id);
CREATE POLICY "Users can insert own profile" ON profiles
  FOR INSERT WITH CHECK (auth.uid() = id AND role = 'traveler');
CREATE POLICY "Users can update own profile" ON profiles
  FOR UPDATE USING (auth.uid() = id) WITH CHECK (auth.uid() = id AND role = (SELECT role FROM profiles WHERE id = auth.uid()));

-- Booking policies (customer & camp operator scoped)
CREATE POLICY "Users and operators can view authorized bookings" ON bookings
  FOR SELECT USING (
    auth.uid() = user_id
    OR EXISTS (
      SELECT 1 FROM operators
      WHERE operators.camp_id = bookings.camp_id AND operators.user_id = auth.uid()
    )
  );

CREATE POLICY "Authenticated users can create own bookings" ON bookings
  FOR INSERT WITH CHECK (auth.uid() = user_id AND status = 'pending');

-- Reviews policies (authenticated user only)
CREATE POLICY "Authenticated users can create own reviews" ON reviews
  FOR INSERT WITH CHECK (auth.uid() = user_id);

-- Operator ownership policies (never expose private operator data publicly)
CREATE POLICY "Operators can view own record" ON operators
  FOR SELECT USING (auth.uid() = user_id);

CREATE POLICY "Operators can update own record" ON operators
  FOR UPDATE USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);

CREATE POLICY "Operators can manage own camps" ON camps
  FOR ALL USING (
    EXISTS (SELECT 1 FROM operators WHERE operators.camp_id = camps.id AND operators.user_id = auth.uid())
  )
  WITH CHECK (
    EXISTS (SELECT 1 FROM operators WHERE operators.camp_id = camps.id AND operators.user_id = auth.uid())
  );

CREATE POLICY "Operators can manage own tent types" ON tent_types
  FOR ALL USING (
    EXISTS (SELECT 1 FROM operators WHERE operators.camp_id = tent_types.camp_id AND operators.user_id = auth.uid())
  )
  WITH CHECK (
    EXISTS (SELECT 1 FROM operators WHERE operators.camp_id = tent_types.camp_id AND operators.user_id = auth.uid())
  );

CREATE POLICY "Operators can manage own availability" ON availability
  FOR ALL USING (
    EXISTS (SELECT 1 FROM operators WHERE operators.camp_id = availability.camp_id AND operators.user_id = auth.uid())
  )
  WITH CHECK (
    EXISTS (SELECT 1 FROM operators WHERE operators.camp_id = availability.camp_id AND operators.user_id = auth.uid())
  );

-- Referral links policy (owner-scoped)
CREATE POLICY "Users can view own referral links" ON referral_links
  FOR SELECT USING (auth.uid() = user_id);
