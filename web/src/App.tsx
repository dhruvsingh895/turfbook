import { Route, Routes } from 'react-router-dom';
import { Layout } from './components/Layout';
import { ProtectedRoute } from './components/ProtectedRoute';
import { AdminPage } from './pages/AdminPage';
import { BookingDetailPage } from './pages/BookingDetailPage';
import { BrowsePage } from './pages/BrowsePage';
import { LoginPage } from './pages/LoginPage';
import { ManageTurfPage } from './pages/ManageTurfPage';
import { MyBookingsPage } from './pages/MyBookingsPage';
import { NewTurfPage } from './pages/NewTurfPage';
import { NotFoundPage } from './pages/NotFoundPage';
import { OwnerPage } from './pages/OwnerPage';
import { RegisterPage } from './pages/RegisterPage';
import { TurfDetailPage } from './pages/TurfDetailPage';
import { WaitlistPage } from './pages/WaitlistPage';

export function App() {
  return (
    <Routes>
      <Route element={<Layout />}>
        <Route path="/" element={<BrowsePage />} />
        <Route path="/turfs/:id" element={<TurfDetailPage />} />
        <Route path="/login" element={<LoginPage />} />
        <Route path="/register" element={<RegisterPage />} />

        <Route
          path="/bookings"
          element={
            <ProtectedRoute>
              <MyBookingsPage />
            </ProtectedRoute>
          }
        />
        <Route
          path="/bookings/:id"
          element={
            <ProtectedRoute>
              <BookingDetailPage />
            </ProtectedRoute>
          }
        />
        <Route
          path="/waitlist"
          element={
            <ProtectedRoute>
              <WaitlistPage />
            </ProtectedRoute>
          }
        />

        {/* Any signed-in player can open the owner hub to apply or check status. */}
        <Route
          path="/owner"
          element={
            <ProtectedRoute>
              <OwnerPage />
            </ProtectedRoute>
          }
        />
        <Route
          path="/owner/turfs/new"
          element={
            <ProtectedRoute roles={['OWNER']}>
              <NewTurfPage />
            </ProtectedRoute>
          }
        />
        <Route
          path="/owner/turfs/:id"
          element={
            <ProtectedRoute roles={['OWNER']}>
              <ManageTurfPage />
            </ProtectedRoute>
          }
        />

        <Route
          path="/admin"
          element={
            <ProtectedRoute roles={['ADMIN']}>
              <AdminPage />
            </ProtectedRoute>
          }
        />

        <Route path="*" element={<NotFoundPage />} />
      </Route>
    </Routes>
  );
}
