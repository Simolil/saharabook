import React from 'react';
import { BrowserRouter as Router, Routes, Route, Navigate, useLocation, useParams } from 'react-router-dom';
import { HelmetProvider } from 'react-helmet-async';
import { LanguageProvider } from './lib/LanguageContext';
import Layout from './components/Layout';
import { LayoutGroup, AnimatePresence, motion } from 'motion/react';
import { ScrollManagerInit, PageScrollHandler } from './components/ScrollManager';
import { CAMP_SLUG_ALIASES } from './lib/canonical';

// Pages
import Home from './pages/Home';
import DestinationHub from './pages/DestinationHub';
import FoumZguidHub from './pages/FoumZguidHub';
import CampDetail from './pages/CampDetail';
import TourDetail from './pages/TourDetail';
import ScamGuide from './pages/ScamGuide';
import Compare from './pages/Compare';
import BookingFlow from './pages/BookingFlow';
import PartnerPortal from './pages/PartnerPortal';
import ProgramDetail from './pages/ProgramDetail';

function RedirectToCanonicalCamp() {
  const { slug } = useParams<{ slug: string }>();
  const canonicalSlug = slug ? CAMP_SLUG_ALIASES[slug.toLowerCase()] || slug : '';
  return <Navigate to={canonicalSlug ? `/camps/${canonicalSlug}` : '/destinations/foum-zguid'} replace />;
}

function CampRouteOrRedirect() {
  const { slug } = useParams<{ slug: string }>();
  const lower = slug?.toLowerCase() || '';
  if (lower && CAMP_SLUG_ALIASES[lower]) {
    return <Navigate to={`/camps/${CAMP_SLUG_ALIASES[lower]}`} replace />;
  }
  return <CampDetail />;
}

function RedirectToCanonicalProgram() {
  const { slug } = useParams<{ slug: string }>();
  return <Navigate to={slug ? `/foum-zguid/${slug}` : '/destinations/foum-zguid'} replace />;
}

function AnimatedRoutes() {
  const location = useLocation();

  return (
    <LayoutGroup id="dunecamps-app">
      <AnimatePresence mode="wait" initial={false}>
        <motion.div
          key={location.pathname}
          initial={{ opacity: 0, y: 10 }}
          animate={{ 
            opacity: 1, 
            y: 0,
            transition: { duration: 0.2, ease: [0.22, 1, 0.36, 1] }
          }}
          exit={{ 
            opacity: 0,
            transition: { duration: 0.15, ease: 'easeOut' }
          }}
          className="w-full flex-1 flex flex-col min-h-[calc(100vh-16rem)]"
        >
          <PageScrollHandler />
          <Routes location={location}>
            <Route path="/" element={<Home />} />
            <Route path="/destinations/foum-zguid" element={<FoumZguidHub />} />
            <Route path="/destinations/foumzguid" element={<Navigate to="/destinations/foum-zguid" replace />} />
            <Route path="/destination/foum-zguid" element={<Navigate to="/destinations/foum-zguid" replace />} />
            <Route path="/destination/foumzguid" element={<Navigate to="/destinations/foum-zguid" replace />} />
            <Route path="/destinations/foum-zguid/:slug" element={<RedirectToCanonicalCamp />} />
            <Route path="/destinations/foumzguid/:slug" element={<RedirectToCanonicalCamp />} />
            <Route path="/destination/foum-zguid/:slug" element={<RedirectToCanonicalCamp />} />
            <Route path="/destination/foumzguid/:slug" element={<RedirectToCanonicalCamp />} />
            <Route path="/foum-zguid/:slug" element={<ProgramDetail />} />
            <Route path="/programs/:slug" element={<RedirectToCanonicalProgram />} />
            <Route path="/destinations/:id" element={<DestinationHub />} />
            <Route path="/camps/:slug" element={<CampRouteOrRedirect />} />
            <Route path="/tours/:slug" element={<TourDetail />} />
            <Route path="/scam-guide" element={<ScamGuide />} />
            <Route path="/compare" element={<Compare />} />
            <Route path="/book/:campSlug" element={<BookingFlow />} />
            <Route path="/partners" element={<PartnerPortal />} />
          </Routes>
        </motion.div>
      </AnimatePresence>
    </LayoutGroup>
  );
}

export default function App() {
  return (
    <HelmetProvider>
      <LanguageProvider>
        <Router>
          <ScrollManagerInit />
          <Layout>
            <AnimatedRoutes />
          </Layout>
        </Router>
      </LanguageProvider>
    </HelmetProvider>
  );
}
