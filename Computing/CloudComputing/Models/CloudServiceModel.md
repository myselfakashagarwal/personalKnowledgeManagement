## Cloud Service Models
Cloud service models define the level of abstraction and operational responsibility shared between the cloud provider and the customer. As you move from Infrastructure as a Service (IaaS) to Platform as a Service (PaaS) and Software as a Service (SaaS), the provider assumes increasing responsibility for managing the technology stack, allowing customers to focus more on application development or business operations.
### Infrastructure as a Service (IaaS)
Infrastructure as a Service (IaaS) provides virtualized computing resources over the internet. The cloud provider manages the physical infrastructure, including data centres, networking, storage hardware, virtualization, and hypervisors. Customers are responsible for provisioning and managing operating systems, middleware, runtime environments, application software, and application data.

Typical resources include virtual machines, block and object storage, virtual networking, load balancers, and firewalls. Customers install and configure system-level services such as web servers, databases, monitoring agents, logging frameworks, CI/CD pipelines, and security tools before deploying their applications.

IaaS offers maximum flexibility and control while requiring the greatest operational effort from the customer.
### Platform as a Service (PaaS)
Platform as a Service (PaaS) provides a fully managed application platform on top of the underlying infrastructure. The cloud provider manages the infrastructure, operating systems, runtime environments, middleware, scaling, patching, and platform services. Customers focus primarily on developing, deploying, and maintaining their application code and data.

PaaS platforms commonly provide managed services such as application hosting, databases, CI/CD integration, monitoring, logging, autoscaling, authentication, and API management. Developers do not need to configure or maintain the underlying servers or operating systems.

PaaS significantly reduces operational overhead and accelerates application development while offering less infrastructure-level control than IaaS.
### Software as a Service (SaaS)
Software as a Service (SaaS) delivers complete, ready-to-use software applications over the internet. The cloud provider manages the entire technology stack, including infrastructure, operating systems, runtime environments, application software, updates, security, backups, and maintenance.

Customers simply access the application through a web browser, mobile application, or API. They are responsible only for configuring application-specific settings, managing users, business data, and organisational workflows.

SaaS eliminates the need to develop, deploy, or maintain software infrastructure, allowing organisations to focus entirely on business operations.


| Component        | On Premises | IaaS     | PaaS     | SaaS     |
| ---------------- | ----------- | -------- | -------- | -------- |
| Applications     | Customer    | Customer | Customer | Provider |
| Application Data | Customer    | Customer | Customer | Customer |
| Runtime          | Customer    | Customer | Provider | Provider |
| Middleware       | Customer    | Customer | Provider | Provider |
| Operating System | Customer    | Customer | Provider | Provider |
| Virtualization   | Customer    | Provider | Provider | Provider |
| Servers          | Customer    | Provider | Provider | Provider |
| Storage          | Customer    | Provider | Provider | Provider |
| Networking       | Customer    | Provider | Provider | Provider |
