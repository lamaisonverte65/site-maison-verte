import { lazy, Suspense, useEffect, useState } from "react";
import { supabase } from "../supabaseClient";
import { fetchAdminData } from "../services/adminDataService";
import { getAdminSourceLabel, getUnavailableAdminSources } from "../services/adminLoadState";
import {
  fetchAdminDataForRole,
  fetchHousekeepingData,
  createHousekeepingNote,
  reportCleaningIssue,
  fetchHousekeepingNotes,
} from "../services/housekeepingService";
import {
  createCheckoutSession,
  prepareInitialCheckoutBooking,
  buildInitialCheckoutAcceptanceContext,
  createManualPayment,
  refundBookingPayment,
  createRefundOperationId,
  buildRefundSubmission,
  sendDecisionEmail,
  logBookingEvent,
  completeDecisionNotification,
  decisionNotificationMessage,
} from "../services/bookingActionsService";

import AdminLogin from "./AdminLogin";
import { styles } from "../components/admin/adminStyles";
import RequestsPanel from "../components/admin/RequestsPanel";
import ReservationsPanel from "../components/admin/ReservationsPanel";
import ReservationPanel from "../components/admin/ReservationPanel";
import CustomersPanel from "../components/admin/CustomersPanel";
import PaymentsPanel from "../components/admin/PaymentsPanel";
import AdminTopBar from "../components/admin/AdminTopBar";
import BackupPanel from "../components/admin/BackupPanel";
import AdminHomePanel from "../components/admin/AdminHomePanel";
import VisitsPanel from "../components/admin/VisitsPanel";
import SummaryPanel from "../components/admin/SummaryPanel";
import ReviewsPanel from "../components/admin/ReviewsPanel";
import StripePayoutsPanel from "../components/admin/StripePayoutsPanel";
import CommunicationPanel from "../components/admin/communication/CommunicationPanel";
import CrmPanel from "../components/admin/crm/CrmPanel";
import UsersPanel from "../components/admin/users/UsersPanel";

import { shouldRenderAdminCalendar } from "../components/admin/calendar/calendarRefreshPolicy";
import { ActionModal } from "../components/admin/AdminUi";
import {
  formatMoney,
  daysUntil,
  getAmounts,
} from "../utils/adminFormatters";
import { useReservationData } from "../hooks/useReservationData";
import { useCustomerData } from "../hooks/useCustomerData";
import { useVisitsData } from "../hooks/useVisitsData";
import { usePaymentData } from "../hooks/usePaymentData";
import { useAdminStats } from "../hooks/useAdminStats";
import { useNavigationContext } from "../hooks/useNavigationContext";
import { resolveCustomerForBooking } from "../utils/adminRecordLinks";
import { contactIdentity } from "../utils/customerVCard";
import { useCommunicationData } from "../hooks/useCommunicationData";
import { useCrmData } from "../hooks/useCrmData";
import { useAdminPermissions } from "../hooks/useAdminPermissions";
import { useAdminUsers } from "../hooks/useAdminUsers";
import { applyManualBookingDecision } from "../../shared/bookingDecisionGuards.js";


const CalendarAdmin = lazy(() => import("../components/CalendarAdmin"));
const PricingAdmin = lazy(() => import("../components/PricingAdmin"));
const DeclarationsPanel = lazy(() => import("../components/admin/DeclarationsPanel"));
const InvoicesPanel = lazy(() => import("../components/admin/InvoicesPanel"));

const ACTIVE_BLOCKING_STATUSES = ["accepted", "deposit_paid", "paid", "fully_paid", "confirmed"];

function LazyAdminSection({ children }) {
  return (
    <Suspense fallback={<p style={styles.info}>Chargement du module…</p>}>
      {children}
    </Suspense>
  );
}

export default function Admin() {
  const [session, setSession] = useState(null);
  const [authLoading, setAuthLoading] = useState(true);
  const [bookingRequests, setBookingRequests] = useState([]);
  const [customers, setCustomers] = useState([]);
  const [payments, setPayments] = useState([]);
  const [customerInvoices, setCustomerInvoices] = useState([]);
  const [cleaningIssues, setCleaningIssues] = useState([]);
  const [additionalCharges, setAdditionalCharges] = useState([]);
  const [customerCreditNotes, setCustomerCreditNotes] = useState([]);
  const [bookingEvents, setBookingEvents] = useState([]);
  const [emailLogs, setEmailLogs] = useState([]);
  const [guestReviews, setGuestReviews] = useState([]);
  const [siteVisitSummary, setSiteVisitSummary] = useState(null);
  const [ownVisitorId, setOwnVisitorId] = useState("");
  const [adminTrackingDisabled, setAdminTrackingDisabled] = useState(true);
  const [confirmedReservations, setConfirmedReservations] = useState([]);
  const [stripePayouts, setStripePayouts] = useState([]);
  const [stripeBalanceTransactions, setStripeBalanceTransactions] = useState([]);
  const [externalFinancials, setExternalFinancials] = useState([]);
  const [housekeepingReservations, setHousekeepingReservations] = useState([]);
  const [ownerHousekeepingNotes, setOwnerHousekeepingNotes] = useState([]);
  const [selectedRequest, setSelectedRequest] = useState(null);
  const [paymentFocusId, setPaymentFocusId] = useState(null);
  const [invoiceFocusId, setInvoiceFocusId] = useState(null);
  const [calendarEditRequest, setCalendarEditRequest] = useState(null);
  const [activeTab, setActiveTab] = useState("home");
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  const [customerFilter, setCustomerFilter] = useState("all");
  const [customerSort, setCustomerSort] = useState({ key: "last_name", direction: "asc" });
  const [modal, setModal] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [dataLoadErrors, setDataLoadErrors] = useState({});

  const adminUsersData = useAdminUsers({ session });
  const permissions = useAdminPermissions(session, adminUsersData.currentAdminUser);
  const isHousekeepingUser = adminUsersData.currentAdminUser?.role === "housekeeping";

  const navigation = useNavigationContext({
    customers,
    setActiveTab,
    setSelectedRequest,
  });

  useEffect(() => {
    checkSession();
    const { data: { subscription } } = supabase.auth.onAuthStateChange((_event, currentSession) => {
      setSession(currentSession);
      setAuthLoading(false);
    });
    return () => subscription.unsubscribe();
  }, []);

  useEffect(() => {
    try {
      window.localStorage.setItem("lmv_admin_browser", "1");
      setOwnVisitorId(window.localStorage.getItem("lmv_visitor_id") || "");
      setAdminTrackingDisabled(window.localStorage.getItem("lmv_admin_browser") === "1");
    } catch {
      // L'absence de localStorage ne doit pas bloquer l'administration.
    }
  }, []);

  useEffect(() => {
    if (session && adminUsersData.currentAdminUser) loadAdminData();
  }, [session?.user?.id, adminUsersData.currentAdminUser?.id, adminUsersData.currentAdminUser?.role]);

  useEffect(() => {
    if (!bookingRequests.length || selectedRequest) return;
    const params = new URLSearchParams(window.location.search);
    const bookingId = params.get("reservation") || params.get("booking");
    if (!bookingId) return;
    const booking = bookingRequests.find((item) => item.id === bookingId);
    if (!booking) return;
    setSelectedRequest(booking);
    setActiveTab("reservations");
  }, [bookingRequests, selectedRequest]);

  async function checkSession() {
    const { data: { session } } = await supabase.auth.getSession();
    setSession(session);
    setAuthLoading(false);
  }

  async function handleLogout() {
    await supabase.auth.signOut();
    setSession(null);
  }

  async function loadAdminData() {
    setLoading(true);
    setError("");

    try {
      const adminData = await fetchAdminDataForRole(adminUsersData.currentAdminUser?.role, {
        loadHousekeeping: () => fetchHousekeepingData({ accessToken: session?.access_token }),
        loadOwner: () => fetchAdminData(supabase),
      });
      if (isHousekeepingUser) {
        setDataLoadErrors({});
        setHousekeepingReservations(adminData.reservations || []);
        return;
      }
      setDataLoadErrors(adminData.loadErrors || {});
      const financialAggregatesByBooking = new Map(
        (adminData.bookingFinancialAggregates || []).map((aggregate) => [aggregate.booking_request_id, aggregate]),
      );
      const nextRequests = adminData.bookingRequests.map((request) => ({
        ...request,
        financial_ledger: financialAggregatesByBooking.get(request.id) || null,
      }));

      setBookingRequests(nextRequests);
      setCustomers(adminData.customers);
      setPayments(adminData.payments);
      setCustomerInvoices(adminData.customerInvoices || []);
      setCleaningIssues(adminData.cleaningIssues || []);
      setAdditionalCharges(adminData.additionalCharges || []);
      setCustomerCreditNotes(adminData.customerCreditNotes || []);
      setBookingEvents(adminData.bookingEvents);
      setEmailLogs(adminData.emailLogs);
      setGuestReviews(adminData.guestReviews);
      setSiteVisitSummary(adminData.siteVisitSummary);
      setConfirmedReservations(adminData.confirmedReservations);
      setStripePayouts(adminData.stripePayouts);
      setStripeBalanceTransactions(adminData.stripeBalanceTransactions);
      setExternalFinancials(adminData.externalFinancials || []);
      setSelectedRequest((current) => current ? nextRequests.find((request) => request.id === current.id) || current : current);
    } catch (error) {
      setDataLoadErrors({});
      setError(error.message || "Erreur lors du chargement des données admin.");
    } finally {
      setLoading(false);
    }
  }

  async function saveHousekeepingNote(reservationId, note) {
    await createHousekeepingNote({ accessToken: session?.access_token, reservationId, note });
    await loadAdminData();
  }

  async function saveHousekeepingCleaningIssue(reservationId, note) {
    await reportCleaningIssue({ accessToken: session?.access_token, bookingId: reservationId, note });
    await loadAdminData();
  }

  function selectReservation(request) {
    if (!request) return;
    setSelectedRequest(request);
  }

  function openCalendarReservation(request) {
    selectReservation(request);
  }

  function editReservation(request) {
    if (!request) return;
    // L’édition se fait désormais directement dans la fiche réservation complète.
    // On conserve cette fonction pour compatibilité avec les anciens appels éventuels.
    setSelectedRequest(request);
  }


  function closeReservation() {
    setSelectedRequest(null);
    setCalendarEditRequest(null);
  }

  function hasDateConflict(currentRequest) {
    return bookingRequests.some((request) => {
      if (request.id === currentRequest.id) return false;
      if (!ACTIVE_BLOCKING_STATUSES.includes(request.status)) return false;
      return currentRequest.start_date < request.end_date && currentRequest.end_date > request.start_date;
    });
  }


  function openAcceptModal(request) {
    if (hasDateConflict(request)) {
      alert("Impossible d’accepter : une autre demande est déjà acceptée/payée/confirmée sur ces dates.");
      return;
    }

    const untilArrival = daysUntil(request.start_date);
    const requestedFullPayment = request.payment_preference === "full";
    const paymentMode = untilArrival !== null && (untilArrival <= 30 || requestedFullPayment) ? "total" : "deposit";
    const helper = paymentMode === "total"
      ? untilArrival !== null && untilArrival <= 30
        ? "La réservation est à 30 jours ou moins : le lien Stripe demandera le paiement total."
        : "Le client a choisi le paiement intégral : le lien Stripe demandera la totalité du séjour."
      : `Le client a choisi l’acompte de ${Math.round(Number(request.deposit_rate ?? 0.30) * 100)} %. Le solde sera demandé à J-30, soit dans ${Math.max((untilArrival ?? 30) - 30, 0)} jour${Math.max((untilArrival ?? 30) - 30, 0) > 1 ? "s" : ""}.`;

    setModal({
      type: "accept",
      request,
      title: "Accepter la demande",
      currentAccommodationPrice: request.accommodation_net ?? request.accommodation_gross ?? "",
      normalAccommodationPrice: request.accommodation_gross ?? request.accommodation_net ?? "",
      price: "",
      message: paymentMode === "total"
        ? "Votre demande est acceptée. La réservation sera confirmée après paiement du montant total du séjour."
        : "Votre demande est acceptée. La réservation sera confirmée après paiement de l’acompte.",
      helper,
      confirmText: "Je confirme l’acceptation et l’envoi du lien de paiement.",
    });
  }

  function openRefuseModal(request) {
    setModal({
      type: "refuse",
      request,
      title: "Refuser la demande",
      message: "Nous sommes désolés, mais les dates demandées ne sont malheureusement pas disponibles.",
      helper: "Le client recevra ce message par email.",
      confirmText: "Je confirme le refus de cette demande.",
    });
  }

  function openConfirmModal(request) {
    setModal({
      type: "confirm",
      request,
      title: "Confirmer la réservation manuellement",
      message: "Votre réservation est confirmée. Merci pour votre confiance.",
      helper: "À utiliser uniquement en secours manuel. Stripe confirme automatiquement après paiement.",
      confirmText: "Je confirme manuellement cette réservation.",
    });
  }

  function openCancelModal(request) {
    const paid = getAmounts(request).paid;
    setModal({
      type: "cancel",
      request,
      title: "Annuler / rembourser la réservation",
      message: "La réservation est annulée. Le remboursement sera traité selon les conditions applicables.",
      helper: `Montant déjà payé : ${formatMoney(paid)}. Choisis qui annule et le remboursement à effectuer. L'action Stripe sera déclenchée après confirmation.`,
      confirmText: "Je confirme l’annulation et l’éventuel remboursement Stripe.",
      cancellationType: "client",
      refundMode: "policy",
      refundAmount: "",
      refundOperationId: createRefundOperationId(),
    });
  }

  function openManualPaymentModal(request, reason = "solde") {
    const amounts = getAmounts(request);
    const amountPaid = Number(amounts.paid || 0);
    const suggestedAmounts = {
      acompte: Math.max(Number(amounts.deposit || 0) - amountPaid, 0),
      solde: Math.max(Number(amounts.total || 0) - amountPaid, 0),
      total: Number(amounts.total || 0),
      complement: "",
    };

    const titles = {
      acompte: "Demander un acompte",
      solde: "Demander le solde",
      total: "Demander un paiement total",
      complement: "Demander un complément",
    };

    const messages = {
      acompte: "Merci de régler l’acompte via le lien sécurisé ci-dessous afin de confirmer votre réservation.",
      solde: "Merci de régler le solde de votre séjour via le lien sécurisé ci-dessous.",
      total: "Merci de régler le montant total convenu pour votre séjour via le lien sécurisé ci-dessous.",
      complement: "Merci de régler le complément demandé via le lien sécurisé ci-dessous.",
    };

    setModal({
      type: "manual_payment",
      request,
      title: titles[reason] || "Envoyer un lien de paiement",
      price: suggestedAmounts[reason] === 0 ? "" : String(suggestedAmounts[reason] ?? ""),
      reason,
      message: messages[reason] || "Merci de procéder au paiement via le lien sécurisé ci-dessous.",
      helper: "Le lien Stripe sera créé depuis l’admin et envoyé au client. Le motif choisi pilotera les statuts après paiement.",
      confirmText: "Je confirme la création du lien Stripe et l’envoi de l’email au client.",
    });
  }

  function openRefundOnlyModal(request) {
    const paid = getAmounts(request).paid;
    setModal({
      type: "refund_only",
      request,
      title: "Remboursement simple sans annulation",
      message: "Un remboursement va être effectué sans annuler votre réservation.",
      helper: `Montant déjà payé : ${formatMoney(paid)}. Cette action déclenche un remboursement Stripe mais ne change pas le statut de la réservation et ne libère pas les dates.`,
      confirmText: "Je confirme ce remboursement Stripe sans annulation de la réservation.",
      refundMode: "custom",
      refundAmount: "",
      refundOperationId: createRefundOperationId(),
    });
  }

  async function submitModal(values) {
    if (!modal) return;
    const request = modal.request;

    if (!values.confirmed) return alert("Coche la case de confirmation avant de valider.");
    if (!values.message?.trim()) return alert("Le message est obligatoire.");

    try {
      if (modal.type === "accept") {
        const hasSpecialPrice = values.price !== null && values.price !== undefined && String(values.price).trim() !== "";
        const proposedPrice = hasSpecialPrice ? Number(values.price) : null;
        if (hasSpecialPrice && (!Number.isFinite(proposedPrice) || proposedPrice <= 0)) return alert("Tarif spécial invalide.");

        if (request.status === "pending") {
          await prepareInitialCheckoutBooking(supabase, request, proposedPrice, values.message);
        }

        const checkoutSession = await createCheckoutSession(supabase, request);
        const daysBeforeArrival = daysUntil(request.start_date);
        const acceptanceContext = buildInitialCheckoutAcceptanceContext(checkoutSession, daysBeforeArrival);

        const notification = await completeDecisionNotification({
          send: async () => await sendDecisionEmail(supabase, request, "accepted", values.message),
          record: (status) => logBookingEvent(
            supabase, request.id, "booking_accepted", "Demande acceptée",
            status === "sent" ? acceptanceContext.eventMessage : `Lien de paiement créé. Tarif proposé : ${acceptanceContext.totalPrice} €`,
            { ...acceptanceContext.eventMetadata, notification_status: status },
          ),
        });
        alert(decisionNotificationMessage("Demande acceptée, lien Stripe créé.", notification));
      }

      if (modal.type === "refuse") {
        await applyManualBookingDecision(supabase, request, "refused");
        const notification = await completeDecisionNotification({
          send: async () => await sendDecisionEmail(supabase, request, "refused", values.message),
          record: (status) => logBookingEvent(supabase, request.id, "booking_refused", "Demande refusée", values.message, { notification_status: status }),
        });
        alert(decisionNotificationMessage("Demande refusée.", notification));
      }

      if (modal.type === "confirm") {
        await applyManualBookingDecision(supabase, request, "confirmed");
        await supabase.from("booking_requests").update({ status: "expired", updated_at: new Date().toISOString() })
          .neq("id", request.id)
          .in("status", ["pending", "accepted"])
          .lt("start_date", request.end_date)
          .gt("end_date", request.start_date);
        const notification = await completeDecisionNotification({
          send: async () => await sendDecisionEmail(supabase, request, "confirmed", values.message),
          record: (status) => logBookingEvent(supabase, request.id, "booking_confirmed_manual", "Réservation confirmée manuellement", values.message, { notification_status: status }),
        });
        alert(decisionNotificationMessage("Réservation confirmée.", notification));
      }

      if (modal.type === "cancel") {
        const result = await refundBookingPayment(supabase, request, buildRefundSubmission(modal, values));
        const refunded = Number(result.refundedAmount || 0);
        alert(refunded > 0
          ? `Réservation annulée et remboursement Stripe effectué : ${formatMoney(refunded)}.`
          : "Réservation annulée sans remboursement Stripe.");
      }

      if (modal.type === "refund_only") {
        const result = await refundBookingPayment(supabase, request, buildRefundSubmission(modal, values, { action: "refund_only", refundOnly: true }));
        const refunded = Number(result.refundedAmount || 0);
        alert(refunded > 0
          ? `Remboursement Stripe effectué sans annulation : ${formatMoney(refunded)}.`
          : "Aucun remboursement Stripe n’a été effectué.");
      }

      if (modal.type === "manual_payment") {
        const amount = Number(values.price || 0);
        if (!amount || amount <= 0) return alert("Montant invalide.");

        const paymentResult = await createManualPayment(supabase, request, amount, values.reason || "solde", values.message);
        alert(paymentResult.reused
          ? "Ce lien Stripe est déjà actif. Aucun nouvel email n’a été envoyé ; utilise le renvoi vérifié si nécessaire."
          : "Lien de paiement créé, enregistré et email envoyé au client.");
      }

      setModal(null);
      await loadAdminData();
    } catch (error) {
      alert("Erreur : " + error.message);
    }
  }


  async function updateCustomer(customerId, updates) {
    if (!customerId || !updates || Object.keys(updates).length === 0) return;

    const payload = { ...updates }; // customers n'a pas de colonne updated_at
    const { error } = await supabase.from("customers").update(payload).eq("id", customerId);
    if (error) throw error;

    setCustomers((currentCustomers) => currentCustomers.map((customer) => (
      customer.id === customerId ? { ...customer, ...payload } : customer
    )));
    await loadAdminData();
  }

  async function addCustomer(values = {}) {
    const firstName = String(values.firstName || "").trim();
    const lastName = String(values.lastName || "").trim();
    const email = String(values.email || "").trim();
    const phone = String(values.phone || "").trim();
    const address = String(values.address || "").trim();
    const postalCode = String(values.postalCode || "").trim();
    const city = String(values.city || "").trim();
    const country = String(values.country || "").trim();

    if (!firstName || !lastName) throw new Error("Le prénom et le nom sont obligatoires.");

    const { data, error } = await supabase.from("customers").insert([{
      first_name: firstName,
      last_name: lastName,
      email: email || null,
      phone: phone || null,
      address: address || null,
      postal_code: postalCode || null,
      city: city || null,
      country: country || null,
      source: "admin",
      booking_count: 0,
    }]).select().single();

    if (error) throw error;
    await loadAdminData();
    return data;
  }

  async function importCustomerContacts(incoming = []) {
    if (!Array.isArray(incoming) || incoming.length > 3000) throw new Error("Liste de contacts invalide.");
    // Fresh database read before insertion: the preview may be stale.
    const existing = [];
    const pageSize = 500;
    for (let offset = 0; ; offset += pageSize) {
      const { data, error } = await supabase.from("customers").select("id,first_name,last_name,email,phone").order("id").range(offset, offset + pageSize - 1);
      if (error) throw error;
      existing.push(...(data || []));
      if ((data || []).length < pageSize) break;
      if (offset > 20000) throw new Error("Trop de clients pour vérifier les doublons.");
    }
    const ids = existing.map(contactIdentity);
    const newRows = [];
    let skipped = 0;
    for (const contact of incoming) {
      const id = contactIdentity(contact);
      const duplicate = ids.some((x) =>
        (id.customerId && id.customerId === x.customerId) ||
        (id.email && x.email && id.email === x.email) ||
        (id.phone && x.phone && id.phone === x.phone) ||
        (id.name !== "|" && id.name === x.name)
      );
      if (duplicate || !String(contact.firstName || "").trim() || !String(contact.lastName || "").trim()) { skipped++; continue; }
      const safe = (v, max = 255) => String(v || "").trim().slice(0, max) || null;
      newRows.push({ first_name: safe(contact.firstName), last_name: safe(contact.lastName),
        email: safe(contact.email), phone: safe(contact.phone), address: safe(contact.address, 1000),
        postal_code: safe(contact.postalCode, 30), city: safe(contact.city), country: safe(contact.country),
        source: "smartphone_import", booking_count: 0, marketing_consent: false });
      ids.push(id);
    }
    let added = 0;
    for (let i = 0; i < newRows.length; i += 50) {
      const { error } = await supabase.from("customers").insert(newRows.slice(i, i + 50));
      if (error) throw new Error(`Import interrompu après ${added} fiche(s) : ${error.message}`);
      added += Math.min(50, newRows.length - i);
    }
    await loadAdminData();
    return { added, skipped };
  }

  async function deleteCustomer(customer) {
    if (!window.confirm(`Supprimer le client ${customer.first_name || ""} ${customer.last_name || ""} ?`)) return;
    const { error } = await supabase.from("customers").delete().eq("id", customer.id);
    if (error) return alert("Erreur suppression : " + error.message);
    await loadAdminData();
  }

  async function updateReviewStatus(review, status) {
    const updates = {
      status,
      published_at: status === "published" ? new Date().toISOString() : null,
    };

    const { error } = await supabase.from("guest_reviews").update(updates).eq("id", review.id);
    if (error) return alert("Erreur avis : " + error.message);
    await loadAdminData();
  }

  async function deleteGuestReview(review) {
    if (!window.confirm("Supprimer définitivement cet avis ?")) return;
    const { error } = await supabase.from("guest_reviews").delete().eq("id", review.id);
    if (error) return alert("Erreur suppression avis : " + error.message);
    await loadAdminData();
  }

  function handleCustomerSort(key) {
    setCustomerSort((previous) => previous.key === key ? { key, direction: previous.direction === "asc" ? "desc" : "asc" } : { key, direction: "asc" });
  }

  function contactEmail(email) { if (email) window.location.href = `mailto:${email}`; }
  function contactPhone(phone) { if (phone) window.location.href = `tel:${phone}`; }
  function contactSms(phone) { if (phone) window.location.href = `sms:${phone}`; }

  function bulkEmail(target) {
    const list = target === "loyal" ? customers.filter((customer) => Number(customer.booking_count || 0) > 1) : customers;
    const emails = [...new Set(list.map((customer) => customer.email).filter(Boolean))];
    if (emails.length === 0) return alert("Aucun email disponible.");
    const first = emails[0];
    const rest = emails.slice(1).join(",");
    const subject = target === "loyal" ? "La Maison Verte - message clients fidèles" : "La Maison Verte - message clients";
    window.location.href = `mailto:${encodeURIComponent(first)}?bcc=${encodeURIComponent(rest)}&subject=${encodeURIComponent(subject)}`;
  }

  function applyDashboardFilter(filter) {
    setStatusFilter(filter);
    setActiveTab(filter === "pending" ? "requests" : "reservations");
  }

  function openLoyalCustomers() {
    setCustomerFilter("loyal");
    setActiveTab("customers");
  }

  function printWelcomeBooklet() {
    window.open("/livret?print=1", "_blank", "noopener,noreferrer");
  }

  function toggleAdminTracking() {
    try {
      if (adminTrackingDisabled) {
        window.localStorage.removeItem("lmv_admin_browser");
        setAdminTrackingDisabled(false);
        alert("Ce navigateur sera à nouveau compté dans les visites publiques.");
      } else {
        window.localStorage.setItem("lmv_admin_browser", "1");
        setAdminTrackingDisabled(true);
        setOwnVisitorId(window.localStorage.getItem("lmv_visitor_id") || "");
        alert("Ce navigateur ne sera plus compté dans les statistiques publiques.");
      }
    } catch {
      alert("Impossible de modifier le réglage local du navigateur.");
    }
  }

  const {
    sortedReservations,
    pendingRequests,
    selectedReservation,
    selectedReservationData,
  } = useReservationData({
    bookingRequests,
    search: activeTab === "reservations" ? "" : search,
    statusFilter: activeTab === "reservations" ? "all" : statusFilter,
    selectedRequest,
    payments,
    bookingEvents,
    emailLogs,
  });

  const { customerReservations, filteredCustomers } = useCustomerData({
    customers,
    bookingRequests,
    search,
    customerSort,
    customerFilter,
  });

  const {
    dailyVisitStats,
    pageStats,
    visitSourceStats,
    languageStats,
    deviceStats,
  } = useVisitsData({ visitSummary: siteVisitSummary });

  const {
    stats,
    sourceStats,
  } = useAdminStats({
    bookingRequests,
    confirmedReservations,
    customers,
    guestReviews,
    cleaningIssues,
    additionalCharges,
    payments,
    visitSummary: siteVisitSummary,
    stripePayouts,
    stripeBalanceTransactions,
  });

  const { paymentRows } = usePaymentData({
    bookingRequests,
    stripeBalanceTransactions,
    payments,
    externalFinancials,
  });

  const communicationData = useCommunicationData({
    bookingRequests,
    customers,
    emailLogs,
    bookingEvents,
    selectedReservation: selectedReservation || selectedRequest,
    selectedCustomer: navigation.selectedCustomer,
  });

  const crmData = useCrmData({
    customers,
    bookingRequests,
    customerReservations,
  });

  function openCommunicationContext(context = {}) {
    communicationData.setContext(context);
    setSelectedRequest(null);
    setActiveTab("communication");
  }

  function findBookingById(id) {
    return bookingRequests.find((item) => String(item.id) === String(id)) || null;
  }

  function openPaymentForBooking(bookingOrId) {
    const id = typeof bookingOrId === "object" ? bookingOrId?.id : bookingOrId;
    if (!id) return;
    setPaymentFocusId(String(id));
    setSelectedRequest(null);
    setActiveTab("payments");
    window.scrollTo({ top: 0, behavior: "auto" });
  }

  function openInvoiceForBooking(bookingOrId) {
    const id = typeof bookingOrId === "object" ? bookingOrId?.id : bookingOrId;
    if (!id) return;
    setInvoiceFocusId(String(id));
    setSelectedRequest(null);
    setActiveTab("invoices");
    window.scrollTo({ top: 0, behavior: "auto" });
  }

  function openBookingById(id, originTab) {
    const booking = findBookingById(id);
    if (booking) {
      navigation.openReservation(booking, originTab);
      window.requestAnimationFrame(() => document.getElementById("lmv-reservation-sheet")?.scrollIntoView({ behavior: "auto", block: "start" }));
    }
    else alert("Aucune fiche réservation directement reliée à cette entrée.");
  }

  function openCustomerByBookingId(id, originTab) {
    const booking = findBookingById(id);
    if (!booking) {
      alert("Cette entrée ne comporte pas de lien avec une réservation du site.");
      return;
    }
    const customer = resolveCustomerForBooking(customers, booking);
    if (!customer) {
      alert("Fiche client non reliée de manière certaine. Vérifie l'identifiant client, l'email ou le téléphone de la demande. Le payeur peut être différent du demandeur.");
      return;
    }
    navigation.openCustomer(customer, originTab);
    setSelectedRequest(null);
    window.scrollTo({ top: 0, behavior: "auto" });
  }

  const reservationActions = {
    accept: openAcceptModal,
    refuse: openRefuseModal,
    confirm: openConfirmModal,
    cancel: openCancelModal,
    manualPayment: openManualPaymentModal,
    refundOnly: openRefundOnlyModal,
  };

  const contactActions = {
    email: contactEmail,
    phone: contactPhone,
    sms: contactSms,
  };

  const customerActions = {
    update: updateCustomer,
    bulkEmail,
    add: addCustomer,
    importContacts: importCustomerContacts,
    delete: deleteCustomer,
    selectReservation: (request) => navigation.openReservation(request, "customers"),
  };

  const visitsData = {
    stats,
    dailyVisitStats,
    visitSourceStats,
    pageStats,
    deviceStats,
    languageStats,
    requestsLast30: bookingRequests.filter((request) => {
      const created = Date.parse(request.created_at || "");
      const since = new Date();
      since.setHours(0, 0, 0, 0);
      since.setDate(since.getDate() - 29);
      return Number.isFinite(created) && created >= since.getTime();
    }).length,
  };

  const missingForActiveTab = getUnavailableAdminSources(activeTab, dataLoadErrors);
  const tabUnavailable = (tab) => getUnavailableAdminSources(tab, dataLoadErrors).length > 0;
  const failedSources = Object.entries(dataLoadErrors);

  const openedReservation = selectedReservation || selectedRequest;
  const openedReservationId = openedReservation?.id;
  const openedReservationPayments = selectedReservationData?.payments || payments.filter((payment) => payment.booking_request_id === openedReservationId || payment.booking_id === openedReservationId);
  const openedReservationEvents = selectedReservationData?.events || bookingEvents.filter((event) => event.booking_request_id === openedReservationId || event.booking_id === openedReservationId);
  const openedReservationEmailLogs = selectedReservationData?.emailLogs || emailLogs.filter((log) => log.booking_request_id === openedReservationId || log.booking_id === openedReservationId);
  const canManageOpenedReservation = Boolean(openedReservationId) && !openedReservation?.uid;

  useEffect(() => {
    let active = true;
    if (!session?.access_token || !openedReservation) {
      setOwnerHousekeepingNotes([]);
      return () => { active = false; };
    }
    const reservationId = openedReservation.uid
      ? `external:${openedReservation.source}:${openedReservation.uid}`
      : openedReservation.id;
    fetchHousekeepingNotes({ accessToken: session.access_token, reservationId })
      .then((notes) => { if (active) setOwnerHousekeepingNotes(notes); })
      .catch(() => { if (active) setOwnerHousekeepingNotes([]); });
    return () => { active = false; };
  }, [session?.access_token, openedReservation?.id, openedReservation?.uid, openedReservation?.source]);

  if (authLoading) return <p style={{ padding: 30 }}>Chargement...</p>;
  if (!session) return <AdminLogin onLogin={checkSession} />;

  if (isHousekeepingUser) {
    return (
      <main style={styles.page}>
        <AdminTopBar permissions={permissions} onLogout={handleLogout} />

        {loading && <p style={styles.info}>Chargement des données...</p>}
        {error && <p style={styles.error}>Erreur Supabase : {error}</p>}

        {!loading && !error && (
          <LazyAdminSection>
            <CalendarAdmin
            mode="housekeeping"
            housekeepingReservations={housekeepingReservations}
            onHousekeepingNoteCreate={saveHousekeepingNote}
            onHousekeepingCleaningIssueReport={saveHousekeepingCleaningIssue}
            onCalendarUpdated={loadAdminData}
            />
          </LazyAdminSection>
        )}
      </main>
    );
  }

  return (
    <main style={styles.page}>
      <AdminTopBar
        stats={stats}
        search={search}
        statusFilter={statusFilter}
        customerFilter={customerFilter}
        activeTab={activeTab}
        adminTrackingDisabled={adminTrackingDisabled}
        onSearchChange={setSearch}
        onStatusFilterChange={setStatusFilter}
        onCustomerFilterChange={setCustomerFilter}
        onApplyDashboardFilter={applyDashboardFilter}
        onOpenLoyalCustomers={openLoyalCustomers}
        onNavigate={(tab) => { if (tab !== activeTab) { setSelectedRequest(null); navigation.closeCustomer(); setPaymentFocusId(null); setInvoiceFocusId(null); window.scrollTo({ top: 0, behavior: "auto" }); } setActiveTab(tab); }}
        onRefresh={loadAdminData}
        onToggleAdminTracking={toggleAdminTracking}
        onPrintWelcomeBooklet={printWelcomeBooklet}
        onLogout={handleLogout}
        permissions={permissions}
      />

      {!loading && !error && failedSources.length > 0 && (
        <section role="alert" style={styles.error}>
          <strong>Chargement partiel des données de l'administration.</strong>
          <p>Certaines rubriques ou synthèses sont masquées pour ne pas présenter de chiffres incomplets. Les autres restent accessibles. Utilisez « Actualiser » pour réessayer.</p>
          <ul>
            {failedSources.map(([table, message]) => (
              <li key={table}><strong>{getAdminSourceLabel(table)}</strong> : {message}</li>
            ))}
          </ul>
        </section>
      )}
      {!loading && !error && missingForActiveTab.length > 0 && (
        <section role="status" style={styles.info}>
          Données indisponibles pour cette rubrique ({missingForActiveTab.map(getAdminSourceLabel).join(", ")}).
          Aucun résultat vide ni total partiel n'est affiché.
        </section>
      )}

      {!loading && !error && !tabUnavailable("home") && activeTab === "home" && (
        <AdminHomePanel
          bookingRequests={bookingRequests}
          stats={stats}
          guestReviews={guestReviews}
          cleaningIssues={cleaningIssues}
          additionalCharges={additionalCharges}
          onNavigate={setActiveTab}
          onOpenReservation={(request) => { selectReservation(request); setActiveTab("reservations"); }}
        />
      )}

      {!loading && !error && !tabUnavailable("summary") && activeTab === "summary" && (
        <SummaryPanel
          stats={stats}
          sourceStats={sourceStats}
          visitSourceStats={visitSourceStats}
          onNavigate={setActiveTab}
        />
      )}

      {loading && <p style={styles.info}>Chargement des données...</p>}
      {error && <p style={styles.error}>Erreur Supabase : {error}</p>}

      {!loading && !error && activeTab === "requests" && (
        <RequestsPanel
          pendingRequests={pendingRequests}
          selectedRequest={selectedRequest}
          onSelectReservation={selectReservation}
          onShowReservations={() => setActiveTab("reservations")}
        />
      )}

      {!loading && !error && activeTab === "reservations" && (
        <ReservationsPanel
          sortedReservations={sortedReservations}
          selectedRequest={selectedReservation || selectedRequest}
          onSelectReservation={selectReservation}
        />
      )}

      {shouldRenderAdminCalendar({ activeTab, loading, error }) && (
        <section style={styles.panel}>
          <LazyAdminSection>
            <CalendarAdmin
              mode="admin"
              onSelectReservation={openCalendarReservation}
              onCalendarUpdated={loadAdminData}
              reservationToEdit={calendarEditRequest}
              onReservationEditHandled={() => setCalendarEditRequest(null)}
            />
          </LazyAdminSection>
        </section>
      )}

      {!loading && !error && activeTab === "pricing" && <section style={styles.panel}>
        <h2 style={styles.panelTitle}>Tarifs</h2>
        <LazyAdminSection><PricingAdmin mode="all" /></LazyAdminSection>
      </section>}
      {!loading && !error && activeTab === "backups" && permissions.isOwner && <BackupPanel />}

      {!loading && !error && activeTab === "declarations" && (
        <section style={styles.panel}>
          <h2 style={styles.panelTitle}>Déclarations</h2>
          <LazyAdminSection><DeclarationsPanel /></LazyAdminSection>
        </section>
      )}

      {!loading && !error && activeTab === "customers" && (
        <CustomersPanel
          customerFilter={customerFilter}
          onCustomerFilterChange={setCustomerFilter}
          customers={customers}
          bookingRequests={bookingRequests}
          filteredCustomers={filteredCustomers}
          customerSort={customerSort}
          customerReservations={customerReservations}
          customerActions={customerActions}
          contactActions={contactActions}
          onCustomerSort={handleCustomerSort}
          selectedCustomer={navigation.selectedCustomer}
          onSelectCustomer={(customer) => navigation.openCustomer(customer, activeTab)}
          onCloseCustomer={navigation.closeCustomer}
          onOpenCommunication={openCommunicationContext}
          onOpenPayments={openPaymentForBooking}
          onOpenInvoices={openInvoiceForBooking}
          permissions={permissions}
        />
      )}


      {!loading && !error && activeTab === "customers" && (
        <details style={{ marginTop: 10 }}>
          <summary style={{ cursor: "pointer", padding: "9px 12px", background: "#fff", borderRadius: 9, fontWeight: 600 }}>Suivi client avancé : fidélité, relances et segments</summary>
          <CrmPanel
          data={crmData}
          contactActions={contactActions}
          onOpenCustomer={(customer) => navigation.openCustomer(customer, activeTab)}
          onOpenReservation={(request) => { selectReservation(request); setActiveTab("reservations"); }}
          onOpenCommunication={openCommunicationContext}
          onShowAllCustomers={() => {
            setCustomerFilter("all");
            setActiveTab("customers");
          }}
          onShowLoyalCustomers={openLoyalCustomers}
          />
        </details>
      )}



      {!loading && !error && !tabUnavailable("communication") && activeTab === "communication" && (
        <CommunicationPanel
          data={communicationData}
          onOpenReservation={(request) => { selectReservation(request); setActiveTab("reservations"); }}
          onOpenCustomer={(customer) => navigation.openCustomer(customer, "communication")}
          onOpenPayments={openPaymentForBooking}
          onOpenInvoices={openInvoiceForBooking}
        />
      )}

      {!loading && !error && activeTab === "users" && (
        <UsersPanel
          data={adminUsersData}
          permissions={permissions}
        />
      )}

      {!loading && !error && !tabUnavailable("reviews") && activeTab === "reviews" && (
        <ReviewsPanel
          guestReviews={guestReviews}
          onUpdateReviewStatus={updateReviewStatus}
          onDeleteGuestReview={deleteGuestReview}
        />
      )}

      {!loading && !error && !tabUnavailable("visits") && activeTab === "visits" && (
        <VisitsPanel
          data={visitsData}
          onRefresh={loadAdminData}
        />
      )}

      {!loading && !error && !tabUnavailable("payments") && activeTab === "payments" && (
        <PaymentsPanel
          paymentRows={paymentRows}
          platformReadError={dataLoadErrors.external_reservation_financials}
          onRefresh={loadAdminData}
          focusedBookingId={paymentFocusId}
          onOpenCustomer={(row) => openCustomerByBookingId(row.bookingRequestId, "payments")}
          onOpenReservation={(row) => openBookingById(row.bookingRequestId, "payments")}
          onOpenInvoices={(row) => openInvoiceForBooking(row.bookingRequestId)}
          onOpenCommunication={(row) => {
            const booking = findBookingById(row.bookingRequestId);
            if (booking) openCommunicationContext({ reservation: booking });
          }}
          onOpenStripePayouts={() => { setSelectedRequest(null); setActiveTab("stripe_payouts"); }}
        />
      )}

      {!loading && !error && !tabUnavailable("invoices") && activeTab === "invoices" && (
        <LazyAdminSection>
          <InvoicesPanel
            invoices={customerInvoices}
            creditNotes={customerCreditNotes}
            onRefresh={loadAdminData}
            focusedBookingId={invoiceFocusId}
            onOpenReservation={(bookingId) => openBookingById(bookingId, "invoices")}
            onOpenCustomer={(bookingId) => openCustomerByBookingId(bookingId, "invoices")}
            onOpenPayments={(bookingId) => openPaymentForBooking(bookingId)}
          />
        </LazyAdminSection>
      )}

      {!loading && !error && !tabUnavailable("stripe_payouts") && activeTab === "stripe_payouts" && (
        <StripePayoutsPanel
          stripePayouts={stripePayouts}
          stripeBalanceTransactions={stripeBalanceTransactions}
          onRefresh={loadAdminData}
          onOpenReservation={(bookingId) => openBookingById(bookingId, "stripe_payouts")}
          onOpenPayments={(bookingId) => openPaymentForBooking(bookingId)}
        />
      )}

      {!loading && !error && openedReservation && tabUnavailable("reservation_details") && (
        <p role="status" style={styles.info}>Fiche réservation temporairement masquée : données financières ou historique incomplets.</p>
      )}

      {!loading && !error && !tabUnavailable("reservation_details") && openedReservation && (
        <section id="lmv-reservation-sheet" style={{ ...styles.panel, marginTop: "18px" }}>
          <div style={styles.panelHeader}>
            <div>
              <h2 style={styles.panelTitle}>Fiche réservation</h2>

            </div>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              <button style={styles.smallButton} onClick={() => openPaymentForBooking(openedReservation)}>Paiements</button>
              <button style={styles.smallButton} onClick={() => openInvoiceForBooking(openedReservation)}>Factures</button>
              <button style={styles.smallButton} onClick={() => openCommunicationContext({ reservation: openedReservation })}>Messages</button>
              <button style={styles.smallButton} onClick={closeReservation}>Fermer la fiche</button>
            </div>
          </div>

          <ReservationPanel
            request={openedReservation}
            payments={openedReservationPayments}
            events={openedReservationEvents}
            emailLogs={openedReservationEmailLogs}
            housekeepingNotes={ownerHousekeepingNotes}
            invoice={customerInvoices.find((invoice) => invoice.booking_request_id === openedReservation.id && (invoice.source === "direct" || invoice.source === "booking") && invoice.invoice_kind !== "post_stay_cleaning" && invoice.invoice_kind !== "additional_charge") || null}
            cleaningIssue={cleaningIssues.find((issue) => issue.booking_request_id === openedReservation.id) || null}
            cleaningInvoice={customerInvoices.find((invoice) => invoice.booking_request_id === openedReservation.id && invoice.invoice_kind === "post_stay_cleaning") || null}
            additionalCharges={additionalCharges.filter((charge) => charge.booking_request_id === openedReservation.id)}
            additionalChargeInvoices={customerInvoices.filter((invoice) => invoice.booking_request_id === openedReservation.id && invoice.invoice_kind === "additional_charge")}
            onInvoiceRefresh={loadAdminData}
            onOpenInvoices={() => setActiveTab("invoices")}
            onAccept={openAcceptModal}
            onRefuse={openRefuseModal}
            onConfirm={openConfirmModal}
            onCancel={openCancelModal}
            onManualPayment={openManualPaymentModal}
            onRefundOnly={openRefundOnlyModal}
            onEmail={contactEmail}
            onPhone={contactPhone}
            onSms={contactSms}
            onOpenCustomer={navigation.openCustomerFromReservation}
            onOpenCommunication={openCommunicationContext}
            onEdit={canManageOpenedReservation ? editReservation : undefined}
            onReservationUpdated={loadAdminData}
            permissions={permissions}
            mode="admin"
          />
        </section>
      )}

      {modal && <ActionModal modal={modal} onClose={() => setModal(null)} onSubmit={submitModal} />}
    </main>
  );
}
