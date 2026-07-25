## Cloud Computing
Cloud computing is a service delivery model that provides computing resources over the internet on demand. Instead of owning physical infrastructure, customers rent infrastructure, platforms, or software from a cloud provider and pay only for the resources they consume. Resources can be provisioned and released rapidly through APIs, allowing applications to scale without requiring long term hardware ownership. Depending on the service model, the provider manages different layers of the computing stack while the customer manages the remaining components.
## Essential Characteristics (NIST)
The National Institute of Standards and Technology (NIST) defines cloud computing through five essential characteristics that distinguish it from traditional infrastructure.
### On Demand Self Service
Users can provision compute, storage, networking, and other cloud resources automatically through management consoles or APIs without requiring manual interaction with the cloud provider.
### Broad Network Access
Cloud services are available over standard network protocols and can be accessed from heterogeneous client platforms including web browsers, mobile devices, desktops, thin clients, and APIs.
### Resource Pooling
The provider pools physical computing resources to serve multiple customers using a multi tenant architecture. Resources are dynamically allocated and reassigned based on demand with location independence at the region or availability zone level.
### Rapid Elasticity
Resources can be provisioned and released rapidly, often automatically, allowing applications to scale up or down according to workload demand. From the customer's perspective, available resources appear virtually unlimited.
### Measured Service
Cloud platforms continuously monitor and meter resource usage such as compute time, storage, bandwidth, and API usage. Metering enables usage based billing, monitoring, and capacity optimisation.
## Architecture
Cloud architecture can be divided into three logical layers based on responsibility: **Hardware**, **System**, and **API/Service**.
### Hardware Layer
The hardware layer consists of the physical infrastructure on which cloud services operate. A cloud provider manages multiple **Regions**, each containing multiple **Availability Zones (AZs)**. An Availability Zone is an isolated fault domain consisting of one or more physically separate data centres with independent power, cooling, and networking.

Each data centre contains rows of racks connected through top of rack switches and aggregation networks. Each rack contains physical servers.

A server consists of CPUs, cores, hardware threads, NUMA memory, DRAM, local SSD or NVMe storage, PCIe devices, network interface cards, and management firmware. This layer provides raw compute, storage, memory, and networking capacity without virtualization.
### System Layer
The system layer virtualizes physical hardware into isolated, schedulable resource pools. Each server runs a hypervisor such as KVM, Hyper-V, Xen, or a provider specific virtualization platform.

CPU virtualization maps virtual CPUs to physical cores using hardware virtualization extensions. Memory virtualization provides isolated address spaces using technologies such as Second Level Address Translation (SLAT). Devices are exposed through paravirtual drivers or SR-IOV with IOMMU enforced isolation.

Regional control planes maintain host inventory, health status, hardware capabilities, and topology information. Placement engines schedule workloads based on available capacity, NUMA locality, accelerator requirements, rack diversity, and availability zone constraints.

Distributed storage systems aggregate storage across multiple servers using replication or erasure coding. Software Defined Networking (SDN) creates virtual networks, virtual interfaces, routing, and security policies independent of the physical network.

The system layer also enforces tenancy models:
- **Shared Tenancy:** Multiple tenants share physical hosts with hardware enforced isolation.
- **Dedicated Host:** A complete physical server is reserved for a single customer.
- **Bare Metal:** Customers are allocated physical servers directly without a hypervisor while remaining integrated with the cloud control plane.
### API/Service Layer
The API/Service layer is the interface through which users interact with cloud infrastructure. It exposes services via web consoles, REST APIs, SDKs, and command line tools to provision, configure, monitor, and manage cloud resources.

A request such as launching a virtual machine is translated into system layer operations including authentication, policy validation, resource allocation, virtual machine creation, network configuration, storage attachment, and control plane updates. The API layer does not manage hardware directly; it orchestrates the system layer, which provisions and manages the underlying physical resources.

[[Computing/CloudComputing/Models/Models]]
