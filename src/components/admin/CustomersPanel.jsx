import { useState } from "react";
import { styles } from "./adminStyles";
import CustomerList from "./customer/CustomerList";
import CustomerDetails from "./customer/CustomerDetails";
import CustomerCreateModal from "./CustomerCreateModal";
import CustomerVCardExchange from "./customer/CustomerVCardExchange";
import PermissionGate from "./common/PermissionGate";
import { ADMIN_PERMISSIONS } from "../../utils/adminPermissions";

export default function CustomersPanel({
  customerFilter,
  onCustomerFilterChange,
  filteredCustomers,
  customers,
  bookingRequests,
  customerSort,
  customerReservations,
  customerActions,
  contactActions,
  onCustomerSort,
  onOpenCommunication,
  onOpenPayments,
  onOpenInvoices,
  permissions,
  selectedCustomer: contextSelectedCustomer = null,
  onSelectCustomer,
  onCloseCustomer,
}) {
  const [selectedCustomer, setSelectedCustomer] = useState(null);
  const [showCreateCustomer, setShowCreateCustomer] = useState(false);

  const targetCustomer = contextSelectedCustomer || selectedCustomer;
  const selectedCustomerFromList = targetCustomer
    ? filteredCustomers.find((customer) => customer.id === targetCustomer.id) || targetCustomer
    : null;

  const selectedCustomerReservations = selectedCustomerFromList
    ? customerReservations.get(selectedCustomerFromList.id) || []
    : [];

  function openCustomerDetails(customer) {
    setSelectedCustomer(customer);
    onSelectCustomer?.(customer);
  }

  function closeCustomerDetails() {
    setSelectedCustomer(null);
    onCloseCustomer?.();
  }

  return (
    <section style={styles.panel}>
      <div style={styles.panelHeader}>
        <div>
          <h2 style={styles.panelTitle}>Clients {customerFilter === "loyal" ? "fidèles" : ""}</h2>
        </div>
        <div style={styles.headerActions}>
          {customerFilter === "loyal" && (
            <button style={styles.smallButton} onClick={() => onCustomerFilterChange("all")}>
              Voir tous les clients
            </button>
          )}
          <PermissionGate permissions={permissions} permission={ADMIN_PERMISSIONS.manageCommunication}>
            <button style={styles.addButton} onClick={() => customerActions.bulkEmail("all")}>Email tous les clients</button>
            <button style={styles.addButton} onClick={() => customerActions.bulkEmail("loyal")}>Email clients fidèles</button>
          </PermissionGate>
          <PermissionGate permissions={permissions} permission={ADMIN_PERMISSIONS.manageCustomers}>
            <CustomerVCardExchange customers={customers || []} filteredCustomers={filteredCustomers} bookingRequests={bookingRequests} onImport={customerActions.importContacts} />
            <button style={styles.addButton} onClick={() => setShowCreateCustomer(true)}>Ajouter client</button>
          </PermissionGate>
        </div>
      </div>

      {showCreateCustomer && (
        <CustomerCreateModal
          onClose={() => setShowCreateCustomer(false)}
          onCreate={customerActions.add}
          onOpenExisting={openCustomerDetails}
        />
      )}

      {selectedCustomerFromList && (
        <CustomerDetails
          customer={selectedCustomerFromList}
          reservations={selectedCustomerReservations}
          customerActions={customerActions}
          contactActions={contactActions}
          onClose={closeCustomerDetails}
          onOpenCommunication={onOpenCommunication}
          onOpenPayments={onOpenPayments}
          onOpenInvoices={onOpenInvoices}
          permissions={permissions}
        />
      )}

      <CustomerList
        customers={filteredCustomers}
        customerSort={customerSort}
        customerReservations={customerReservations}
        customerActions={customerActions}
        contactActions={contactActions}
        onCustomerSort={onCustomerSort}
        onOpenCustomer={openCustomerDetails}
        selectedCustomerId={selectedCustomerFromList?.id}
      />
    </section>
  );
}
