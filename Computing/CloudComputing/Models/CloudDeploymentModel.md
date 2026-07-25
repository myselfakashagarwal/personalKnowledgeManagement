## Deployment Models
Deployment models define where cloud infrastructure is deployed, who owns it, who manages it, and how resources are shared.
### Public Cloud
Infrastructure is owned and managed by a cloud provider. Customers provision resources through APIs while the provider manages the underlying hardware, networking, virtualization, and control plane. Resources are typically shared using a multi tenant model.
### Private Cloud
Infrastructure is dedicated to a single organization and implements cloud capabilities such as virtualization, resource pooling, and self service provisioning. It may be hosted on premises or in a colocation facility. The organization or a managed service provider operates the cloud platform.
### On Premises
Infrastructure is owned and managed entirely by the organization. Hardware, networking, storage, operating systems, and virtualization are deployed within enterprise data centres. Cloud features such as self service provisioning and resource pooling may not be present.
### Hybrid Cloud
Hybrid cloud combines on premises or private cloud infrastructure with one or more public cloud providers. Workloads, networking, identity, and management are integrated across environments while each platform maintains its own infrastructure.
### Multi Cloud
Multi cloud uses services from multiple public cloud providers. Each provider operates independently while workloads are managed using common orchestration and automation tools.
### Community Cloud
Infrastructure is shared by multiple organizations with common regulatory, security, or operational requirements. Governance and operational policies are shared among participating organizations or a trusted provider.
### Distributed Cloud
Infrastructure is deployed across multiple physical locations but managed through a single cloud provider control plane. Resources may run in edge locations, customer premises, or regional data centres while remaining part of one cloud platform.

| Deployment Model | Ownership | Management | Tenancy | Primary Use Case |
|------------------|-----------|------------|---------|------------------|
| Public Cloud | Cloud provider | Cloud provider | Multi tenant | General purpose cloud workloads |
| Private Cloud | Single organization | Organization or managed provider | Single tenant | Enterprise workloads |
| On Premises | Single organization | Organization | Single tenant | Complete infrastructure control |
| Hybrid Cloud | Shared | Shared | Mixed | On premises and cloud integration |
| Multi Cloud | Multiple providers | Multiple providers | Multi tenant | Vendor diversification |
| Community Cloud | Multiple organizations | Shared governance | Multi organization | Shared compliance requirements |
| Distributed Cloud | Cloud provider | Cloud provider | Typically multi tenant | Edge computing and low latency |